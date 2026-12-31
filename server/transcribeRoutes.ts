/**
 * Model transcription jobs: a recording in, a private transcription out.
 *
 * The site never runs a model. It keeps a queue (collection `transcribeJobs`)
 * and workers pull from it: a worker claims the oldest queued job, downloads
 * the recording, runs source separation and the model, and posts back events
 * and the finished piece. Workers only make outbound calls, so they can sit
 * anywhere (HAI-Res/idtap-transcribe is the worker).
 *
 * Two surfaces:
 *  - user routes, mounted under the Bearer-authenticated /api router:
 *      POST /api/transcribe          start a job on a recording the caller may view
 *      GET  /api/transcribe          the caller's recent jobs
 *      GET  /api/transcribe/:id      status, events and the piece id when done
 *      POST /api/transcribe/:id/cancel
 *      POST /api/transcribe/batch   operator-enabled Slurm corpus
 *      GET  /api/transcribe/batch/:batchId
 *      POST /api/transcribe/batch/:batchId/cancel
 *      GET  /api/transcribe/workers (operator status)
 *    and the same routes under /session for the web app's cookie sign-in.
 *  - worker routes, mounted at /worker with a shared token
 *    (IDTAP_WORKER_TOKEN; with it unset the whole feature is off):
 *      GET  /worker/demand (Slurm token only)
 *      POST /worker/claim
 *      GET  /worker/job/:id/audio
 *      POST /worker/job/:id/events
 *      POST /worker/job/:id/result
 *      POST /worker/job/:id/release  (hand a job back before the worker is shut down)
 *
 * Which worker gets a job: batches go to the cluster workers (IDTAP_SLURM_TOKEN). A single request goes to the
 * always-on worker (IDTAP_WORKER_TOKEN). If that one is busy or down, so that the request is still queued after
 * OVERFLOW_MS, it is offered to the cluster as well, and whichever worker is ready first takes it.
 *
 * Who may start jobs: IDTAP_TRANSCRIBE_USERS, a comma-separated list of user
 * emails, or `*` for every signed-in user. Unset means nobody.
 */
import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import { Collection, ObjectId } from 'mongodb';

import { mediaPath } from './mediaConfig';
import { canView, isOwner, type Permissioned } from '../shared/authz';

/**
 * The two vocal trajectory models.
 *  - syllable-refiner: any tradition; estimates syllables and cuts trajectories at them (distilled from the
 *    proposer-refiner). Needs a tonic.
 *  - hindustani-lm-rl: Hindustani only; a language-model transformer fine-tuned with RL. Estimates Sa.
 */
export const MODELS = ['syllable-refiner', 'hindustani-lm-rl'] as const;
export type Model = (typeof MODELS)[number];
export const MODEL_LABELS: Record<Model, string> = {
  'syllable-refiner': 'Syllable proposer-refiner distilled model',
  'hindustani-lm-rl': 'Hindustani LM-RL model',
};
/** Ids used before 2026-12-06; still accepted from clients and workers, stored and shown as the new ones. */
export const OLD_MODEL_IDS: Record<string, Model> = { student: 'syllable-refiner', rg_world_tx: 'hindustani-lm-rl' };
export const canonicalModel = (m: unknown): string => OLD_MODEL_IDS[String(m)] ?? String(m);

/**
 * Languages the syllable-refiner can write syllables in (its phoneme pack); for hin and yue-jyutping the words
 * come from a recogniser. Without one it writes syllable starts with no text.
 */
export const LANGUAGES = ['hin', 'yue-jyutping', 'kmr-script_latin'] as const;

/** What is installed on the cluster workers: one model, these languages (or none). */
const SLURM_LANGUAGES: readonly unknown[] = [undefined, 'hin', 'yue-jyutping'];
const runsOnSlurm = (model: Model, language: unknown) => model === 'syllable-refiner' && SLURM_LANGUAGES.includes(language);

/** What the worker is sent, best first: [directory and extension under audio/, content type]. */
const AUDIO_FORMATS: [string, string][] = [['wav', 'audio/wav'], ['opus', 'audio/ogg'], ['mp3', 'audio/mpeg']];

/** A running job whose worker has been silent this long goes back in the queue. */
export const STALE_MS = 10 * 60 * 1000;
/** A job is tried this many times before it fails for good. */
export const MAX_ATTEMPTS = 2;
/** A single request still queued after this long is offered to the cluster too. An idle always-on worker asks every 5 s. */
export const OVERFLOW_MS = 60 * 1000;
/** Borrowed GPUs are taken back without notice. A job handed back this many times is no longer let off its attempts. */
export const MAX_RELEASES = 30;
/** Events kept per job (progress lines are replaced, not appended). */
const MAX_EVENTS = 200;

interface Collections {
  transcribeJobs: Collection;
  transcribeWorkers?: Collection;
  transcriptions: Collection;
  audioRecordings: Collection;
  users: Collection;
}

export interface TranscribeOptions {
  /** Shared secret of the workers; undefined turns the feature off. */
  workerToken?: string;
  slurmToken?: string;
  batchUsers?: string[];
  /** Emails allowed to start jobs, or ['*']. */
  allowedUsers?: string[];
  /** Longest recording accepted, seconds (from the recording's own duration when stored). */
  maxAudioSeconds?: number;
  now?: () => Date;
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): TranscribeOptions {
  return {
    workerToken: env.IDTAP_WORKER_TOKEN || undefined,
    slurmToken: env.IDTAP_SLURM_TOKEN || undefined,
    batchUsers: (env.IDTAP_BATCH_USERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    allowedUsers: (env.IDTAP_TRANSCRIBE_USERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    maxAudioSeconds: Number(env.IDTAP_TRANSCRIBE_MAX_SECONDS) || 30 * 60,
  };
}

const oid = (s: string): ObjectId | null => (ObjectId.isValid(s) ? new ObjectId(s) : null);

/** What a client sees of a job. */
const publicJob = (j: any) => ({
  _id: j._id,
  status: j.status,
  batchId: j.batchId,
  model: j.params?.model === undefined ? undefined : canonicalModel(j.params.model),
  language: j.params?.language,
  recordingId: j.recordingId,
  createdAt: j.createdAt,
  startedAt: j.startedAt,
  finishedAt: j.finishedAt,
  events: j.events ?? [],
  pieceId: j.pieceId,
  error: j.error,
});

/**
 * `auth` says how the caller was identified upstream: 'bearer' (the /api router: req.user.id is the
 * Google sub) or 'session' (the web app's cookie: req.user.uid is the Mongo user _id).
 */
export function transcribeUserRoutes(
  collections: Collections, opts: TranscribeOptions = optionsFromEnv(), auth: 'bearer' | 'session' = 'bearer',
) {
  const router = express.Router();
  const now = opts.now ?? (() => new Date());

  const actor = async (req: express.Request) => {
    const u = req.user as { id?: string; uid?: string; email?: string } | undefined;
    const sessionId = auth === 'session' && u?.uid && ObjectId.isValid(u.uid) ? new ObjectId(u.uid) : null;
    if (auth === 'session' && !sessionId) return undefined;
    const user = await collections.users.findOne(sessionId ? { _id: sessionId } : { sub: u?.id });
    return user ? { id: user._id.toString(), email: String(user.email || u?.email || '').toLowerCase() } : undefined;
  };
  const allowed = (email: string) =>
    !!opts.workerToken && !!opts.allowedUsers?.length && (opts.allowedUsers.includes('*') || opts.allowedUsers.includes(email));

  const batchAllowed = (email: string) => allowed(email) && opts.slurmToken &&
    opts.slurmToken !== opts.workerToken && opts.batchUsers?.includes(email);
  const slurmEnabled = !!opts.slurmToken && opts.slurmToken !== opts.workerToken;
  const activeStates = ['queued', 'running'];
  const submit = (batch: boolean): express.RequestHandler => async (req, res) => {
    let lock: { _id: ObjectId; transcriptionLock: Date } | undefined;
    try {
      const me = await actor(req);
      if (!me) return res.status(401).json({ error: 'User not authenticated' });
      if (!allowed(me.email) || (batch && !batchAllowed(me.email))) {
        return res.status(403).json({ error: 'Model transcription is not enabled for this account' });
      }
      const rows = batch ? req.body?.items : [req.body ?? {}];
      if (!Array.isArray(rows) || !rows.length || rows.length > 128) {
        return res.status(400).json({ error: 'Supply 1 to 128 items' });
      }
      const batchId = batch ? new ObjectId().toString() : undefined;
      const inherit = req.body?.inheritPermissions === true;
      const seen = new Set<string>();
      const docs = [];
      for (const b of rows) {
        if (!b || typeof b !== 'object') return res.status(400).json({ error: 'Invalid item' });
        const model = canonicalModel(b.model ?? 'syllable-refiner') as Model;
        if (!MODELS.includes(model)) return res.status(400).json({ error: `model must be one of ${MODELS.join(', ')}` });
        if (b.language !== undefined && !(LANGUAGES as readonly string[]).includes(b.language)) {
          return res.status(400).json({ error: `language must be one of ${LANGUAGES.join(', ')}` });
        }
        if (b.voice !== undefined && b.voice !== 'M' && b.voice !== 'F') return res.status(400).json({ error: 'voice must be M or F' });
        for (const k of ['tonic', 'lam'] as const) {
          if (b[k] !== undefined && !(typeof b[k] === 'number' && isFinite(b[k]) && b[k] > 0)) {
            return res.status(400).json({ error: `${k} must be a positive number` });
          }
        }
        if (model === 'syllable-refiner' && b.tonic === undefined) {
          return res.status(400).json({ error: 'the syllable-refiner model needs a tonic (Hz)' });
        }
        const recId = oid(String(b.recordingId ?? ''));
        if (!recId) return res.status(400).json({ error: 'recordingId is required' });
        const recording = await collections.audioRecordings.findOne({ _id: recId });
        if (!recording) return res.status(404).json({ error: 'Recording not found' });
        if (!canView(recording as Permissioned, me.id)) return res.status(403).json({ error: 'forbidden' });
        if (opts.maxAudioSeconds && typeof recording.duration === 'number' && recording.duration > opts.maxAudioSeconds) {
          return res.status(413).json({ error: `Recording is longer than ${Math.round(opts.maxAudioSeconds / 60)} minutes` });
        }
        if (batch && b.language === 'kmr-script_latin') return res.status(400).json({ error: 'Kurmanji is not installed on Slurm' });
        if (batch && model !== 'syllable-refiner') return res.status(400).json({ error: 'Slurm supports syllable-refiner only' });
        if (inherit && !isOwner(recording as Permissioned, me.id)) return res.status(403).json({ error: 'Only the owner can copy sharing lists' });
        if (seen.has(recId.toString())) return res.status(400).json({ error: 'Duplicate recording' });
        seen.add(recId.toString());
        const params: Record<string, unknown> = { model, voice: b.voice ?? 'M', separate: b.separate !== false };
        for (const k of ['tonic', 'lam'] as const) if (b[k] !== undefined) params[k] = b[k];
        if (b.language !== undefined) params.language = b.language;
        for (const k of ['title', 'raga'] as const) if (typeof b[k] === 'string' && b[k]) params[k] = String(b[k]).slice(0, 200);
        docs.push({ _id: new ObjectId(), userID: me.id, recordingId: recId.toString(), params,
          status: batch ? 'staging' : 'queued', attempts: 0, events: [], createdAt: now(),
          ...(batch ? { batchId, pool: 'slurm' } : {}),
          ...(!batch && slurmEnabled && runsOnSlurm(model, b.language) ? { overflow: true } : {}), inherit });
      }
      // Serialize submissions across API replicas. A crashed request releases its lease after a minute.
      const t = now();
      const lease = { _id: new ObjectId(me.id), transcriptionLock: new Date(t.getTime() + 60_000) };
      const acquired = await collections.users.updateOne(
        { _id: lease._id, $or: [{ transcriptionLock: { $exists: false } }, { transcriptionLock: { $lt: t } }] },
        { $set: { transcriptionLock: lease.transcriptionLock } },
      );
      if (!acquired.matchedCount) return res.status(409).json({ error: 'Another submission is in progress' });
      lock = lease;
      const active = await collections.transcribeJobs.findOne({ userID: me.id, status: { $in: activeStates } });
      if (active) return res.status(409).json({ error: 'You already have a transcription running', jobId: active._id });
      if (batch) {
        // Partial inserts cannot be claimed. Publish only after every recording passed validation.
        await collections.transcribeJobs.insertMany(docs);
        await collections.transcribeJobs.updateMany({ batchId, status: 'staging' }, { $set: { status: 'queued' } });
        return res.json({ batchId, jobIds: docs.map(d => d._id) });
      }
      const result = await collections.transcribeJobs.insertOne(docs[0]);
      const ahead = await collections.transcribeJobs.countDocuments({ status: 'queued', batchId: { $exists: false }, _id: { $lt: result.insertedId } });
      res.json({ jobId: result.insertedId, queuedAhead: ahead });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    } finally {
      if (lock) await collections.users.updateOne(lock, { $unset: { transcriptionLock: '' } }).catch(console.error);
    }
  };
  router.post('/transcribe', submit(false));
  router.post('/transcribe/batch', submit(true));

  const batchStatus: express.RequestHandler = async (req, res) => {
    try {
      const me = await actor(req);
      if (!me) return res.status(401).json({ error: 'User not authenticated' });
      const q = { userID: me.id, batchId: req.params.batchId, pool: 'slurm' };
      if (req.method === 'POST') {
        await collections.transcribeJobs.updateMany({ ...q, saving: { $ne: true }, status: { $in: activeStates } },
          { $set: { status: 'cancelled', finishedAt: now() } });
      }
      const jobs = await collections.transcribeJobs.find(q).sort({ _id: 1 }).limit(128).toArray();
      if (!jobs.length) return res.status(404).json({ error: 'Batch not found' });
      res.json({ batchId: q.batchId, jobs: jobs.map(publicJob) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
  router.get('/transcribe/batch/:batchId', batchStatus);
  router.post('/transcribe/batch/:batchId/cancel', batchStatus);
  router.get('/transcribe/workers', async (req, res) => {
    try {
      const me = await actor(req);
      if (!me || !opts.batchUsers?.includes(me.email)) return res.sendStatus(403);
      const workers = await collections.transcribeWorkers?.find({}).sort({ seenAt: -1 }).limit(32).toArray();
      res.json({ now: now(), workers: workers?.map(({ name, pool, seenAt }) => ({ name, pool, seenAt })) || [] });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/transcribe', async (req, res) => {
    try {
      const me = await actor(req);
      if (!me) return res.status(401).json({ error: 'User not authenticated' });
      const jobs = await collections.transcribeJobs.find({ userID: me.id }).sort({ createdAt: -1 }).limit(20).toArray();
      res.json({ enabled: allowed(me.email), models: MODELS, modelLabels: MODEL_LABELS, languages: LANGUAGES, jobs: jobs.map(publicJob) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/transcribe/:id', async (req, res) => {
    try {
      const me = await actor(req);
      const id = oid(req.params.id);
      if (!me) return res.status(401).json({ error: 'User not authenticated' });
      if (!id) return res.status(400).json({ error: 'bad job id' });
      const job = await collections.transcribeJobs.findOne({ _id: id });
      if (!job || job.userID !== me.id) return res.status(404).json({ error: 'Job not found' });
      res.json(publicJob(job));
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/transcribe/:id/cancel', async (req, res) => {
    try {
      const me = await actor(req);
      const id = oid(req.params.id);
      if (!me) return res.status(401).json({ error: 'User not authenticated' });
      if (!id) return res.status(400).json({ error: 'bad job id' });
      const r = await collections.transcribeJobs.updateOne(
        { _id: id, userID: me.id, saving: { $ne: true }, status: { $in: ['queued', 'running'] } },
        { $set: { status: 'cancelled', finishedAt: now() } },
      );
      if (!r.matchedCount) return res.status(404).json({ error: 'No running job with that id' });
      res.json({ cancelled: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

export function transcribeWorkerRoutes(collections: Collections, opts: TranscribeOptions = optionsFromEnv()) {
  const router = express.Router();
  const now = opts.now ?? (() => new Date());

  const SITE_POOL = { pool: { $ne: 'slurm' } }, SLURM_POOL = { pool: 'slurm' };

  router.use((req, res, next) => {
    if (!opts.workerToken) return res.status(404).end();
    const got = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
    const matches = (secret?: string) => {
      if (!secret) return false;
      const want = Buffer.from(secret);
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    };
    if (matches(opts.workerToken)) res.locals.scope = SITE_POOL;
    else if (matches(opts.slurmToken)) res.locals.scope = SLURM_POOL;
    else return res.status(401).json({ error: 'bad worker token' });
    next();
  });

  /** Queued jobs a cluster worker may take now; the always-on worker takes any single request (no batchId). */
  const forCluster = (t: Date) => ({ status: 'queued', $or: [
    { pool: 'slurm' }, { overflow: true, createdAt: { $lt: new Date(t.getTime() - OVERFLOW_MS) } }] });

  // Both kinds of worker clean up after each other: when one is gone, nobody else would return its jobs to the queue.
  const recover = async (t: Date) => {
    await recoverPool(t, SITE_POOL);
    await recoverPool(t, SLURM_POOL);
  };
  const recoverPool = async (t: Date, scope: { pool: unknown }) => {
    const stale = new Date(t.getTime() - STALE_MS);
    // a worker that went quiet: requeue its job, or fail it after the last attempt
    await collections.transcribeJobs.updateMany(
      { ...scope, status: 'running', heartbeatAt: { $lt: stale }, attempts: { $gte: (scope.pool === 'slurm' ? 6 : MAX_ATTEMPTS) } },
      { $set: { status: 'failed', finishedAt: t, error: { code: 'worker', message: 'The worker stopped responding' } } },
    );
    await collections.transcribeJobs.updateMany(
      { ...scope, status: 'running', heartbeatAt: { $lt: stale } },
      { $set: { status: 'queued' }, $unset: { worker: '', saving: '' } },
    );
  };

  // Reap expired leases even after the last GPU was preempted. Return no recording metadata.
  router.get('/demand', async (_req, res) => {
    try {
      const scope = res.locals.scope;
      if (scope.pool !== 'slurm') return res.sendStatus(403);
      const t = now();
      await recover(t);
      // Its last contact is the sign that something is still watching the queue (GET /transcribe/workers).
      await collections.transcribeWorkers?.updateOne({ name: 'dispatcher', pool: 'slurm' }, { $set: { seenAt: t } }, { upsert: true });
      const queued = await collections.transcribeJobs.countDocuments(forCluster(t));
      const running = await collections.transcribeJobs.countDocuments({ ...scope, status: 'running' });
      res.json({ queued, running });
    } catch (err) {
      console.error(err);
      res.sendStatus(500);
    }
  });

  /** The job, if this worker holds it and it is still running. */
  const held = async (req: express.Request) => {
    const id = oid(req.params.id);
    const worker = String(req.headers['x-idtap-worker'] || '');
    if (!id || !worker || !req.res?.locals.scope) return null;
    return collections.transcribeJobs.findOne({ ...req.res.locals.scope, _id: id, status: 'running', worker });
  };

  router.post('/claim', async (req, res) => {
    try {
      const worker = String(req.body?.worker || '');
      // A worker names models by either id; it is offered jobs stored under either too.
      const named: string[] = Array.isArray(req.body?.models) ? req.body.models.map(canonicalModel) : [];
      const models = [...new Set([...named, ...Object.keys(OLD_MODEL_IDS).filter(old => named.includes(OLD_MODEL_IDS[old]))])];
      if (!worker || !models.length) return res.status(400).json({ error: 'worker and models are required' });
      const t = now();
      const scope = res.locals.scope;
      await recover(t);
      await collections.transcribeWorkers?.updateOne({ name: worker, pool: scope.pool === 'slurm' ? 'slurm' : 'site' },
        { $set: { seenAt: t } }, { upsert: true });
      const slurm = scope.pool === 'slurm';
      const filter: Record<string, unknown> = {
        ...(slurm ? forCluster(t) : { status: 'queued', batchId: { $exists: false } }), 'params.model': { $in: models } };
      if (req.body?.canSeparate === false) filter['params.separate'] = false;
      const job = await collections.transcribeJobs.findOneAndUpdate(
        filter,
        // `pool` follows the kind of worker that took it, so the other kind cannot write to it.
        { $set: { status: 'running', worker, pool: slurm ? 'slurm' : 'site', startedAt: t, heartbeatAt: t, events: [] }, $inc: { attempts: 1 } },
        // No batchId sorts first: one person's request does not wait behind a whole batch.
        { sort: { batchId: 1, createdAt: 1 }, returnDocument: 'after' },
      );
      const doc: any = job && 'value' in (job as any) ? (job as any).value : job;   // driver 5 and 6 differ
      if (!doc) return res.status(204).end();
      res.json({ jobId: doc._id, recordingId: doc.recordingId, params: { ...doc.params, model: canonicalModel(doc.params?.model) } });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/job/:id/audio', async (req, res) => {
    try {
      const job = await held(req);
      if (!job) return res.status(404).json({ error: 'Job not held by this worker' });
      // Older recordings have no wav on disk (opus or mp3 only); the worker decodes whatever it is sent.
      const found = AUDIO_FORMATS
        .map(([ext, type]) => ({ file: mediaPath('audio', ext, job.recordingId + '.' + ext), type }))
        .find(f => fs.existsSync(f.file));
      if (!found) return res.status(404).json({ error: 'Recording file missing' });
      res.type(found.type);
      fs.createReadStream(found.file).pipe(res);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/job/:id/events', async (req, res) => {
    try {
      const job = await held(req);
      // 409 tells the worker to stop: the job was cancelled or taken back
      if (!job) return res.status(409).json({ error: 'Job not held by this worker' });
      const holder = { _id: job._id, status: 'running', worker: job.worker };
      const incoming: any[] = Array.isArray(req.body?.events) ? req.body.events.slice(-MAX_EVENTS) : [];
      if (!incoming.length) {
        const beat = await collections.transcribeJobs.updateOne(holder, { $set: { heartbeatAt: now() } });
        return res.status(beat.matchedCount ? 200 : 409).json({ ok: !!beat.matchedCount });
      }
      let events: any[] = job.events ?? [];
      for (const e of incoming) {
        if (!e || typeof e.event !== 'string') continue;
        // one progress line, updated in place
        if (e.event === 'progress' && events.length && events[events.length - 1].event === 'progress') events[events.length - 1] = e;
        else events.push(e);
      }
      events = events.slice(-MAX_EVENTS);
      await collections.transcribeJobs.updateOne(holder, { $set: { events, heartbeatAt: now() } });
      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // A borrowed GPU is about to be taken back: requeue at once instead of after STALE_MS. The interruption is not
  // the job's fault, so it does not use up an attempt. Past the limit the lease expires in the usual way.
  router.post('/job/:id/release', async (req, res) => {
    try {
      const job = await held(req);
      if (!job || (job.released ?? 0) >= MAX_RELEASES) return res.status(409).json({ error: 'Job not released' });
      const r = await collections.transcribeJobs.updateOne(
        { _id: job._id, status: 'running', worker: job.worker, saving: { $ne: true } },
        { $set: { status: 'queued', events: [] }, $unset: { worker: '' }, $inc: { attempts: -1, released: 1 } },
      );
      res.status(r.matchedCount ? 200 : 409).json({ ok: !!r.matchedCount });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/job/:id/result', async (req, res) => {
    try {
      const job = await held(req);
      if (!job) return res.status(409).json({ error: 'Job not held by this worker' });
      const t = now();
      if (req.body?.error) {
        const error = { code: String(req.body.error.code || 'failed'), message: String(req.body.error.message || '').slice(0, 2000) };
        await collections.transcribeJobs.updateOne({ _id: job._id, worker: job.worker, status: 'running', saving: { $ne: true } }, { $set: { status: 'failed', finishedAt: t, error } });
        return res.json({ ok: true });
      }
      const piece = req.body?.piece;
      if (!piece || typeof piece !== 'object' || !Array.isArray(piece.phraseGrid)) {
        return res.status(400).json({ error: 'piece is required' });
      }
      // Ownership, the recording link and privacy are set here, never taken from the worker.
      const insert = { ...piece };
      delete insert._id;
      insert.userID = job.userID;
      insert.audioID = job.recordingId;
      insert.permissions = 'Private';
      insert.explicitPermissions = { edit: [], view: [], publicView: false };
      if (job.inherit) {
        const source = await collections.audioRecordings.findOne({ _id: oid(job.recordingId) });
        if (source && isOwner(source as Permissioned, job.userID)) {
          const ids = (xs: unknown) => Array.isArray(xs) ? xs.filter(x => typeof x === 'string' && oid(x)) : [];
          insert.explicitPermissions.edit = ids(source.explicitPermissions?.edit);
          insert.explicitPermissions.view = ids(source.explicitPermissions?.view);
        }
      }
      insert.dateCreated = t;
      insert.dateModified = t;
      insert.transcribedBy = { model: canonicalModel(job.params?.model), jobId: job._id.toString(), provenance: req.body?.provenance ?? null };
      // Only one delivery can finish a claim. A concurrent cancellation wins if it arrived first.
      const lock = await collections.transcribeJobs.updateOne(
        { _id: job._id, status: 'running', worker: job.worker, saving: { $ne: true } },
        { $set: { saving: true, heartbeatAt: t } },
      );
      if (!lock.matchedCount) return res.status(409).json({ error: 'Job already finishing or cancelled' });
      // Stable key for a retried delivery after a crash between Mongo writes.
      const pieceId = job._id;
      await collections.transcriptions.updateOne({ _id: pieceId }, { $setOnInsert: insert }, { upsert: true });
      await collections.users.updateOne({ _id: new ObjectId(job.userID) }, { $addToSet: { transcriptions: pieceId } } as any);
      await collections.transcribeJobs.updateOne(
        { _id: job._id },
        { $set: { status: 'done', finishedAt: t, pieceId: pieceId.toString() }, $unset: { saving: '' } },
      );
      res.json({ ok: true, pieceId });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}
