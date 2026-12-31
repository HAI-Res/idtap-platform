import { describe, test, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ObjectId } from 'mongodb';
import { optionsFromEnv, transcribeUserRoutes, transcribeWorkerRoutes, MAX_RELEASES, OVERFLOW_MS, STALE_MS } from '../../../server/transcribeRoutes';

import fs from 'fs';
import os from 'os';
import path from 'path';

const media = vi.hoisted(() => ({ root: 'mocked-media' }));
vi.mock('../../../server/mediaConfig', () => ({
  mediaPath: (...segs: string[]) => [media.root, ...segs].join('/'),
}));

// A small in-memory stand-in for the few collection calls the routes make.
const match = (doc: any, q: any): boolean => Object.entries(q).every(([k, v]: [string, any]) => {
  if (k === '$or') return v.some((query: any) => match(doc, query));
  const got = k.split('.').reduce((o, p) => (o == null ? o : o[p]), doc);
  if (v && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date)) {
    if ('$exists' in v) return v.$exists === (got !== undefined);
    if ('$ne' in v) return got !== v.$ne;
    if ('$in' in v) return v.$in.some((x: any) => String(x) === String(got));
    if ('$lt' in v) return got !== undefined && got < v.$lt;
    if ('$gte' in v) return got !== undefined && got >= v.$gte;
  }
  return String(got) === String(v);
});
const apply = (doc: any, u: any) => {
  Object.assign(doc, u.$set ?? {});
  for (const [k, x] of Object.entries(u.$addToSet ?? {})) if (!(doc[k] ??= []).includes(x)) doc[k].push(x);
  for (const k of Object.keys(u.$unset ?? {})) delete doc[k];
  for (const [k, n] of Object.entries(u.$inc ?? {})) doc[k] = (doc[k] ?? 0) + (n as number);
  for (const [k, x] of Object.entries(u.$push ?? {})) (doc[k] ??= []).push(x);
};
const coll = (docs: any[] = []) => ({
  docs,
  findOne: async (q: any) => docs.find(d => match(d, q)) ?? null,
  insertMany: async (ds: any[]) => { docs.push(...ds); },
  insertOne: async (d: any) => { d._id ??= new ObjectId(); docs.push(d); return { insertedId: d._id }; },
  countDocuments: async (q: any) => docs.filter(d => match(d, q)).length,
  updateOne: async (q: any, u: any, opts?: any) => { let d = docs.find(x => match(x, q)); if (!d && opts?.upsert) { d = { ...q, ...u.$setOnInsert }; docs.push(d); } if (d) apply(d, u); return { matchedCount: d ? 1 : 0 }; },
  updateMany: async (q: any, u: any) => { const m = docs.filter(x => match(x, q)); m.forEach(d => apply(d, u)); return { matchedCount: m.length }; },
  findOneAndUpdate: async (q: any, u: any, o: any) => {
    // like Mongo: keys in order, a missing value first
    const by = (a: any, b: any) => {
      for (const k of Object.keys(o.sort)) {
        if (a[k] === b[k]) continue;
        return a[k] === undefined || (b[k] !== undefined && a[k] < b[k]) ? -1 : 1;
      }
      return 0;
    };
    const d = docs.filter(x => match(x, q)).sort(by)[0];
    if (d) apply(d, u);
    return d ?? null;
  },
  find: (q: any) => ({ sort: () => ({ limit: () => ({ toArray: async () => docs.filter(d => match(d, q)) }) }) }),
});

const OWNER = new ObjectId(), OTHER = new ObjectId(), REC = new ObjectId();
const TOKEN = 'worker-secret';
let c: any, clock: Date, opts: any;
const app = (sub = 'owner-sub') => {
  const a = express();
  a.use(express.json());
  a.use('/worker', transcribeWorkerRoutes(c, opts));
  a.use((req, _res, next) => { (req as any).user = { id: sub }; next(); });
  a.use('/api', transcribeUserRoutes(c, opts));
  return a;
};
const W = (r: request.Test) => r.set('Authorization', `Bearer ${TOKEN}`).set('X-IDTAP-Worker', 'w1');

beforeEach(() => {
  clock = new Date('2026-11-20T12:00:00Z');
  c = {
    transcribeJobs: coll(),
    transcribeWorkers: coll(),
    transcriptions: coll(),
    audioRecordings: coll([{ _id: REC, userID: OWNER.toString(), explicitPermissions: { edit: [], view: [], publicView: false } }]),
    users: coll([
      { _id: OWNER, sub: 'owner-sub', email: 'Owner@x.edu' },
      { _id: OTHER, sub: 'other-sub', email: 'other@x.edu' },
    ]),
  };
  opts = { workerToken: TOKEN, allowedUsers: ['owner@x.edu', 'other@x.edu'], maxAudioSeconds: 1800, now: () => clock };
});

describe('starting a job', () => {
  const body = { recordingId: REC.toString(), model: 'student', tonic: 220, voice: 'F' };

  test('the owner of a recording can start one; a second is refused while it runs', async () => {
    const r = await request(app()).post('/api/transcribe').send(body);
    expect(r.status).toBe(200);
    expect(c.transcribeJobs.docs[0]).toMatchObject({ userID: OWNER.toString(), status: 'queued', params: { model: 'syllable-refiner', tonic: 220, voice: 'F', separate: true } });   // sent under the old id
    expect((await request(app()).post('/api/transcribe').send(body)).status).toBe(409);
  });

  test('a private recording cannot be transcribed by someone else', async () => {
    expect((await request(app('other-sub')).post('/api/transcribe').send(body)).status).toBe(403);
  });

  test('off for accounts not on the list, and for everyone without a worker token', async () => {
    opts.allowedUsers = ['other@x.edu'];
    expect((await request(app()).post('/api/transcribe').send(body)).status).toBe(403);
    opts.allowedUsers = ['*']; opts.workerToken = undefined;
    expect((await request(app()).post('/api/transcribe').send(body)).status).toBe(403);
  });

  test('bad input is refused', async () => {
    const post = (b: any) => request(app()).post('/api/transcribe').send(b);
    expect((await post({ ...body, model: 'nope' })).status).toBe(400);
    expect((await post({ ...body, tonic: undefined })).status).toBe(400);     // the student needs a tonic
    expect((await post({ ...body, tonic: -1 })).status).toBe(400);
    expect((await post({ ...body, recordingId: 'x' })).status).toBe(400);
    expect((await post({ ...body, recordingId: new ObjectId().toString() })).status).toBe(404);
    c.audioRecordings.docs[0].duration = 4000;
    expect((await post(body)).status).toBe(413);
  });

  test('model ids: the new ones and the old ones mean the same; a language is checked and kept', async () => {
    const post = (b: any) => request(app()).post('/api/transcribe').send({ recordingId: REC.toString(), tonic: 220, ...b });
    expect((await post({ model: 'syllable-refiner', language: 'klingon' })).status).toBe(400);
    expect((await post({ model: 'hindustani-ml' })).status).toBe(400);
    const r = await post({ model: 'syllable-refiner', language: 'yue-jyutping' });
    expect(r.status).toBe(200);
    expect(c.transcribeJobs.docs[0].params).toMatchObject({ model: 'syllable-refiner', language: 'yue-jyutping' });
    const list = (await request(app()).get('/api/transcribe')).body;
    expect(list.models).toEqual(['syllable-refiner', 'hindustani-lm-rl']);
    expect(list.languages).toContain('yue-jyutping');
    expect(list.jobs[0]).toMatchObject({ model: 'syllable-refiner', language: 'yue-jyutping' });

    // a job stored before the rename is shown, and handed to a worker, under the new id
    c.transcribeJobs.docs[0].params.model = 'student';
    expect((await request(app()).get(`/api/transcribe/${r.body.jobId}`)).body.model).toBe('syllable-refiner');
    const claim = await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['syllable-refiner'] });
    expect(claim.body.params).toMatchObject({ model: 'syllable-refiner', language: 'yue-jyutping' });

    // the other model, by its old id
    c.transcribeJobs.docs[0].status = 'done';
    expect((await post({ model: 'rg_world_tx' })).status).toBe(200);
    expect(c.transcribeJobs.docs[1].params.model).toBe('hindustani-lm-rl');
  });

  test('a job is visible to its owner only', async () => {
    const id = (await request(app()).post('/api/transcribe').send(body)).body.jobId;
    expect((await request(app()).get(`/api/transcribe/${id}`)).body.status).toBe('queued');
    expect((await request(app('other-sub')).get(`/api/transcribe/${id}`)).status).toBe(404);
  });
});

describe('the web app (session sign-in)', () => {
  const sessionApp = (uid?: string) => {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => { if (uid) (req as any).user = { uid }; next(); });
    a.use('/session', transcribeUserRoutes(c, opts, 'session'));
    return a;
  };
  test('the session user id is the Mongo _id; the same rules apply', async () => {
    const body = { recordingId: REC.toString(), model: 'rg_world_tx' };
    const r = await request(sessionApp(OWNER.toString())).post('/session/transcribe').send(body);
    expect(r.status).toBe(200);
    expect(c.transcribeJobs.docs[0].userID).toBe(OWNER.toString());
    expect((await request(sessionApp(OWNER.toString())).get('/session/transcribe')).body.jobs).toHaveLength(1);
    expect((await request(sessionApp(OTHER.toString())).post('/session/transcribe').send(body)).status).toBe(403);
    expect((await request(sessionApp()).post('/session/transcribe').send(body)).status).toBe(401);
    expect((await request(sessionApp('not-an-id')).post('/session/transcribe').send(body)).status).toBe(401);
  });
});

describe('the worker side', () => {
  const start = async () => (await request(app()).post('/api/transcribe')
    .send({ recordingId: REC.toString(), model: 'student', tonic: 220, title: 'T' })).body.jobId as string;

  test('needs the token; is absent when no token is configured', async () => {
    expect((await request(app()).post('/worker/claim').send({ worker: 'w1', models: ['student'] })).status).toBe(401);
    opts.workerToken = undefined;
    expect((await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] })).status).toBe(404);
  });

  test('audio: the wav when there is one, else opus or mp3 with its own type, else 404', async () => {
    media.root = fs.mkdtempSync(path.join(os.tmpdir(), 'idtap-media-'));
    const put = (ext: string, body: string) => {
      fs.mkdirSync(path.join(media.root, 'audio', ext), { recursive: true });
      fs.writeFileSync(path.join(media.root, 'audio', ext, `${REC}.${ext}`), body);
    };
    try {
      const id = await start();
      await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] });
      const audio = () => W(request(app()).get(`/worker/job/${id}/audio`)).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = []; res.on('data', (d: Buffer) => chunks.push(d)); res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect((await audio()).status).toBe(404);
      put('mp3', 'mp3-bytes');
      let r = await audio();
      expect([r.status, r.headers['content-type'], r.body.toString()]).toEqual([200, 'audio/mpeg', 'mp3-bytes']);
      put('opus', 'opus-bytes');
      r = await audio();
      expect([r.status, r.headers['content-type'], r.body.toString()]).toEqual([200, 'audio/ogg', 'opus-bytes']);
      put('wav', 'wav-bytes');
      r = await audio();
      expect([r.status, r.body.toString()]).toEqual([200, 'wav-bytes']);
      expect(r.headers['content-type']).toMatch(/^audio\/(x-)?wav/);
    } finally {
      fs.rmSync(media.root, { recursive: true, force: true });
      media.root = 'mocked-media';
    }
  });

  test('claim, events, result: the piece is private, owned by the requester and linked to the recording', async () => {
    const id = await start();
    expect((await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['rg_world_tx'] })).status).toBe(204);
    const claim = await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] });
    expect(claim.body).toMatchObject({ jobId: id, recordingId: REC.toString(), params: { model: 'syllable-refiner', tonic: 220 } });
    expect((await W(request(app()).post('/worker/claim')).send({ worker: 'w2', models: ['student'] })).status).toBe(204);

    const ev = (events: any[]) => W(request(app()).post(`/worker/job/${id}/events`)).send({ events });
    await ev([{ event: 'phase', phase: 'separate' }, { event: 'progress', done: 1, total: 8 }]);
    await ev([{ event: 'progress', done: 2, total: 8 }]);
    expect((await request(app()).get(`/api/transcribe/${id}`)).body.events).toEqual(
      [{ event: 'phase', phase: 'separate' }, { event: 'progress', done: 2, total: 8 }]);

    const piece = { title: 'T', phraseGrid: [[]], userID: 'someone-else', audioID: 'x', _id: 'y',
      explicitPermissions: { edit: [], view: [], publicView: true } };
    const done = await W(request(app()).post(`/worker/job/${id}/result`)).send({ piece });
    expect(done.status).toBe(200);
    expect(c.transcriptions.docs[0]).toMatchObject({ userID: OWNER.toString(), audioID: REC.toString(),
      explicitPermissions: { edit: [], view: [], publicView: false }, permissions: 'Private' });
    expect(c.users.docs[0].transcriptions).toHaveLength(1);
    const job = (await request(app()).get(`/api/transcribe/${id}`)).body;
    expect(job).toMatchObject({ status: 'done', pieceId: c.transcriptions.docs[0]._id.toString() });
    // the job is finished: the worker can no longer write to it
    expect((await ev([{ event: 'phase', phase: 'x' }])).status).toBe(409);
  });

  test('another worker cannot touch a held job; a cancelled job tells its worker to stop', async () => {
    const id = await start();
    await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] });
    const other = request(app()).post(`/worker/job/${id}/result`).set('Authorization', `Bearer ${TOKEN}`).set('X-IDTAP-Worker', 'w2');
    expect((await other.send({ piece: { phraseGrid: [[]] } })).status).toBe(409);
    await request(app()).post(`/api/transcribe/${id}/cancel`);
    expect((await W(request(app()).post(`/worker/job/${id}/events`)).send({ events: [] })).status).toBe(409);
    expect(c.transcriptions.docs).toHaveLength(0);
  });

  test('a silent worker loses its job: requeued once, then failed', async () => {
    const id = await start();
    const claim = (w: string) => W(request(app()).post('/worker/claim')).send({ worker: w, models: ['student'] });
    await claim('w1');
    clock = new Date(clock.getTime() + STALE_MS + 1000);
    expect((await claim('w2')).body.jobId).toBe(id);                 // second attempt
    clock = new Date(clock.getTime() + STALE_MS + 1000);
    expect((await claim('w3')).status).toBe(204);
    expect(c.transcribeJobs.docs[0]).toMatchObject({ status: 'failed', error: { code: 'worker' } });
  });

  test('a failed run records the error', async () => {
    const id = await start();
    await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] });
    await W(request(app()).post(`/worker/job/${id}/result`)).send({ error: { code: 'audio', message: 'no singing found' } });
    expect((await request(app()).get(`/api/transcribe/${id}`)).body).toMatchObject({ status: 'failed', error: { code: 'audio' } });
  });
});

describe('Slurm corpus queue', () => {
  const row = { recordingId: REC.toString(), tonic: 220, language: 'yue-jyutping' };
  const submit = (items = [row]) => request(app()).post('/api/transcribe/batch').send({ items, inheritPermissions: true });
  const gpu = (r: request.Test) => r.set('Authorization', 'Bearer cluster').set('X-IDTAP-Worker', 'g1');
  const claim = () => gpu(request(app()).post('/worker/claim')).send({ worker: 'g1', models: ['student'] });
  const demand = () => gpu(request(app()).get('/worker/demand'));
  beforeEach(() => { opts.slurmToken = 'cluster'; opts.batchUsers = ['owner@x.edu']; });

  test('requires separate credentials and an operator grant, rejects a bad row before queueing anything', async () => {
    opts.slurmToken = TOKEN;
    await submit().expect(403);
    opts.slurmToken = 'cluster';
    opts.batchUsers = [];
    await submit().expect(403);
    opts.batchUsers = ['owner@x.edu'];
    await submit([row, row]).expect(400);
    await submit(Array(129).fill(row)).expect(400);
    await submit([row, { ...row, recordingId: OTHER.toString() }]).expect(404);
    expect(c.transcribeJobs.docs).toHaveLength(0);
    await W(request(app()).get('/worker/demand')).expect(403);
  });

  test('112 recordings use one submission, independent claims, status and cancellation', async () => {
    const rows = Array.from({ length: 112 }, () => {
      const _id = new ObjectId();
      c.audioRecordings.docs.push({ _id, userID: OWNER.toString() });
      return { ...row, recordingId: _id.toString() };
    });
    const { batchId, jobIds } = (await submit(rows).expect(200)).body;
    expect(jobIds).toHaveLength(112);
    await submit().expect(409);
    await demand().expect(200, { queued: 112, running: 0 });
    await W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student'] }).expect(204);
    const ids = await Promise.all([claim(), claim()]);
    expect(ids[0].body.jobId).not.toBe(ids[1].body.jobId);
    await demand().expect(200, { queued: 110, running: 2 });
    const path = '/api/transcribe/batch/' + batchId;
    await request(app('other-sub')).post(path + '/cancel').expect(404);
    expect((await request(app()).get(path)).body.jobs).toHaveLength(112);
    await request(app()).post(path + '/cancel').expect(200);
    await demand().expect(200, { queued: 0, running: 0 });
    await gpu(request(app()).post('/worker/job/' + ids[0].body.jobId + '/result')).send({ piece: { phraseGrid: [] } }).expect(409);
    const workers = (await request(app()).get('/api/transcribe/workers')).body.workers;
    expect(workers.map((w: any) => w.name)).toEqual(['dispatcher', 'w1', 'g1']);
    await request(app('other-sub')).get('/api/transcribe/workers').expect(403);
  });

  test('a lost GPU returns its lease even if demand polling is the only traffic', async () => {
    await submit();
    const id = (await claim()).body.jobId;
    clock = new Date(+clock + STALE_MS - 1);
    await gpu(request(app()).post('/worker/job/' + id + '/events')).send({ events: [] }).expect(200);
    clock = new Date(+clock + 10);
    await demand().expect(200, { queued: 0, running: 1 });
    clock = new Date(+clock + STALE_MS);
    await demand().expect(200, { queued: 1, running: 0 });
    expect((await claim()).body.jobId).toEqual(id);
  });

  const single = (b: any = {}, sub?: string) => request(app(sub)).post('/api/transcribe').send({ recordingId: REC.toString(), tonic: 220, ...b });
  const site = () => W(request(app()).post('/worker/claim')).send({ worker: 'w1', models: ['student', 'hindustani-lm-rl'] });
  const wait = (ms: number) => { clock = new Date(+clock + ms); };

  test('a single request goes to the always-on worker, and to the cluster only if that one does not take it', async () => {
    const { jobId } = (await single().expect(200)).body;
    wait(OVERFLOW_MS);
    await demand().expect(200, { queued: 0, running: 0 });
    await claim().expect(204);
    expect((await site()).body.jobId).toBe(jobId);                     // free: it takes the song
    c.audioRecordings.docs[0].explicitPermissions.view = [OTHER.toString()];
    const second = (await single({}, 'other-sub').expect(200)).body;   // busy: the next song waits a minute
    wait(OVERFLOW_MS);
    await demand().expect(200, { queued: 0, running: 0 });
    wait(1);
    await demand().expect(200, { queued: 1, running: 0 });
    expect((await claim()).body.jobId).toBe(second.jobId);
    await demand().expect(200, { queued: 0, running: 1 });
    await site().expect(204);
    await W(request(app()).post(`/worker/job/${second.jobId}/events`)).set('X-IDTAP-Worker', 'g1').send({ events: [] }).expect(409);
    await gpu(request(app()).post(`/worker/job/${second.jobId}/release`)).expect(200);
    expect((await site()).body.jobId).toBe(second.jobId);              // handed back: whoever is free first
    await demand().expect(200, { queued: 0, running: 0 });
  });

  test('only what the cluster can run overflows, and nothing without a cluster', async () => {
    const overflowing = [];
    for (const b of [{}, { language: 'hin' }, { language: 'kmr-script_latin' }, { model: 'hindustani-lm-rl' }]) {
      await single(b).expect(200);
      wait(OVERFLOW_MS + 1);
      overflowing.push((await demand()).body.queued);
      c.transcribeJobs.docs.at(-1).status = 'done';
    }
    expect(overflowing).toEqual([1, 1, 0, 0]);
    opts.slurmToken = undefined;
    await single().expect(200);
    expect(c.transcribeJobs.docs.at(-1).overflow).toBeUndefined();
  });

  test('a song on an always-on worker that died is picked up by the cluster', async () => {
    const { jobId } = (await single()).body;
    await site();
    wait(STALE_MS + 1);
    await demand().expect(200, { queued: 1, running: 0 });
    expect((await claim()).body.jobId).toBe(jobId);
  });

  test('an overflowing song is claimed before a batch that was queued earlier; a batch never leaves the cluster', async () => {
    const _id = new ObjectId();
    c.audioRecordings.docs.push({ _id, userID: OWNER.toString() });
    await submit([row, { ...row, recordingId: _id.toString() }]).expect(200);
    c.audioRecordings.docs[0].explicitPermissions.view = [OTHER.toString()];
    wait(1000);
    const mine = (await single({}, 'other-sub').expect(200)).body;
    expect(mine.queuedAhead).toBe(0);
    wait(OVERFLOW_MS + 1);
    await demand().expect(200, { queued: 3, running: 0 });
    expect((await claim()).body.jobId).toBe(mine.jobId);
    await site().expect(204);
    expect((await claim()).body.jobId).toBe(c.transcribeJobs.docs[0]._id.toString());
  });

  test('an interrupted worker hands its job back at once, without using up an attempt', async () => {
    await submit();
    const release = (id: string, who = 'g1') => gpu(request(app()).post(`/worker/job/${id}/release`)).set('X-IDTAP-Worker', who);
    const id = (await claim()).body.jobId;
    await release(id, 'g2').expect(409);
    await release(id).expect(200);
    await release(id).expect(409);                                     // no longer held
    await demand().expect(200, { queued: 1, running: 0 });
    expect(c.transcribeJobs.docs[0]).toMatchObject({ attempts: 0, released: 1, status: 'queued' });
    await claim();
    c.transcribeJobs.docs[0].saving = true;                            // the result is already being stored
    await release(id).expect(409);
    delete c.transcribeJobs.docs[0].saving;
    c.transcribeJobs.docs[0].released = MAX_RELEASES;
    await release(id).expect(409);
    await request(app()).post(`/api/transcribe/${id}/cancel`).expect(200);
    await release(id).expect(409);
    expect(c.transcribeJobs.docs[0].status).toBe('cancelled');
  });

  test('copies current named permissions, never public access or worker-supplied sharing', async () => {
    await submit();
    const id = (await claim()).body.jobId;
    c.audioRecordings.docs[0].explicitPermissions = { edit: [OTHER.toString()], view: [], publicView: true };
    const result = '/worker/job/' + id + '/result';
    await W(request(app()).post(result)).set('X-IDTAP-Worker', 'g1').send({ piece: { phraseGrid: [] } }).expect(409);
    await gpu(request(app()).post(result)).send({ piece: { phraseGrid: [], permissions: 'Public' } }).expect(200);
    expect(c.transcriptions.docs[0]).toMatchObject({ permissions: 'Private', explicitPermissions: {
      edit: [OTHER.toString()], view: [], publicView: false } });
    await gpu(request(app()).post(result)).send({ piece: { phraseGrid: [] } }).expect(409);
  });
});

test('site environment enables only the explicit batch account and its dedicated worker token', async () => {
  const env = { IDTAP_WORKER_TOKEN: TOKEN, IDTAP_TRANSCRIBE_USERS: '*' };
  const data = { items: [{ recordingId: REC.toString(), tonic: 220, language: 'yue-jyutping' }] };
  opts = optionsFromEnv(env);
  await request(app()).post('/api/transcribe/batch').send(data).expect(403);
  opts = optionsFromEnv({ ...env, IDTAP_BATCH_USERS: ' Owner@X.edu, ', IDTAP_SLURM_TOKEN: 'slurm' });
  await request(app('other-sub')).post('/api/transcribe/batch').send(data).expect(403);
  await request(app()).post('/api/transcribe/batch').send(data).expect(200);
  await request(app()).get('/worker/demand').set('Authorization', 'Bearer slurm').expect(200, { queued: 1, running: 0 });
  await request(app()).get('/api/transcribe/workers').expect(200);
});
