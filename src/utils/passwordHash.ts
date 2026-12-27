/**
 * Checking and making password and PIN hashes, off the main thread.
 *
 * bcrypt is slow on purpose: about 140 ms of solid work per hash. Done on the
 * main thread it stops the whole server, so one cashier's PIN, checked against
 * six staff, held up every shop for most of a second. (bcryptjs's own async
 * functions only pause between 100 ms slices of the same thread.)
 *
 * One worker, so a rush of logins queues here instead of taking the processor
 * from the tills. It starts when first needed and stops after a quiet minute,
 * giving its memory back.
 */
import { Worker } from 'worker_threads';

const ROUNDS = 10;
const IDLE_MS = 60_000;

const WORKER = `
const { parentPort, workerData } = require('worker_threads');
const bcrypt = require(workerData.bcrypt);
parentPort.on('message', ({ id, plain, hashes }) => {
    try {
        const value = hashes ? hashes.map(h => bcrypt.compareSync(plain, h)) : bcrypt.hashSync(plain, ${ROUNDS});
        parentPort.postMessage({ id, value });
    } catch (e) {
        parentPort.postMessage({ id, error: e.message });
    }
});`;

type Job = { resolve: (value: any) => void; reject: (error: Error) => void };

let worker: Worker | null = null;
let idle: NodeJS.Timeout | null = null;
let nextId = 0;
const jobs = new Map<number, Job>();

const start = (): Worker => {
    const w = new Worker(WORKER, { eval: true, workerData: { bcrypt: require.resolve('bcryptjs') } });
    const lost = (error: Error) => {
        if (worker !== w) return;
        worker = null;
        for (const job of jobs.values()) job.reject(error);
        jobs.clear();
    };
    w.on('message', ({ id, value, error }) => {
        const job = jobs.get(id);
        jobs.delete(id);
        if (error) job?.reject(new Error(error)); else job?.resolve(value);
        if (!jobs.size) rest(w);
    });
    w.on('error', lost);
    w.on('exit', () => lost(new Error('The password worker stopped.')));
    return w;
};

/** Nothing left to do: let the process exit if it wants to, and stop after a while. */
const rest = (w: Worker) => {
    w.unref();
    idle = setTimeout(() => {
        if (worker === w) worker = null;
        void w.terminate();
    }, IDLE_MS);
    idle.unref();
};

const ask = <T>(job: { plain: string; hashes?: string[] }): Promise<T> => new Promise((resolve, reject) => {
    if (idle) clearTimeout(idle);
    idle = null;
    worker ??= start();
    worker.ref();
    const id = ++nextId;
    jobs.set(id, { resolve, reject });
    worker.postMessage({ id, ...job });
});

export const hashPassword = (plain: string): Promise<string> => ask({ plain });

/** Whether `plain` matches each hash. All are checked, so the time taken says nothing about which matched. */
export const matchesEach = (plain: string, hashes: string[]): Promise<boolean[]> =>
    hashes.length ? ask({ plain, hashes }) : Promise.resolve([]);

export const passwordMatches = async (plain: string, hash: string): Promise<boolean> =>
    (await matchesEach(plain, [hash]))[0];
