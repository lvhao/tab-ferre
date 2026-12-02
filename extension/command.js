import { codes, TabError } from './errors.js';

// One execution owns its browser calls until it has unwound, including cleanup. Chrome
// calls cannot be cancelled, so stop awaiting them and reject every subsequent call instead
// of releasing the queue while the old execution can still issue input.
export class Command {
  #controller = new AbortController();
  #timeout;
  #error;
  #adapters = new WeakMap();
  #scopeSignal;
  chrome;

  constructor(chrome, timeout, action) {
    this.#timeout = timeout;
    this.#error = new TabError(codes.COMMAND_TIMEOUT,
      `${action} timed out inside the extension; outcome unknown, observe the tab before retrying`);
    this.chrome = this.#adapter(chrome);
  }
  async run(work) {
    const timer = setTimeout(() => this.#controller.abort(this.#error), this.#timeout);
    timer?.unref?.();
    try {
      const result = await work();
      this.#controller.signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      this.#controller.abort(this.#error);
    }
  }
  #adapter(target) {
    if (this.#adapters.has(target)) return this.#adapters.get(target);
    const adapter = new Proxy(target, {
      get: (object, key) => {
        const value = Reflect.get(object, key);
        if (typeof value === 'function')
          return (...args) => this.call(() => Reflect.apply(value, object, args));
        return value && typeof value === 'object' ? this.#adapter(value) : value;
      }
    });
    this.#adapters.set(target, adapter);
    return adapter;
  }
  // A batch's safety/deadline signal cancels browser work, not the outer result envelope. This
  // lets it return completed items after unwinding, while late work is still fenced off.
  async scope(signal, work) {
    const previous = this.#scopeSignal;
    this.#scopeSignal = AbortSignal.any([this.#controller.signal, signal]);
    try { return await work(); }
    finally { this.#scopeSignal = previous; }
  }
  async call(work, signal = this.#scopeSignal || this.#controller.signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once:true });
      void (async () => {
        try {
          const result = await work();
          signal.throwIfAborted();
          resolve(result);
        } catch (error) { reject(error); }
        finally { signal.removeEventListener('abort', aborted); }
      })();
    });
  }
  async pause(milliseconds) {
    let timer;
    try {
      await this.call(() => new Promise(resolve => {
        timer = setTimeout(resolve, milliseconds);
      }));
    } finally { clearTimeout(timer); }
  }
  // A resource may be created after Chrome received the request but our wait expired. The
  // late result belongs to this execution, so dispose it without publishing it to a caller.
  acquire(create, dispose) {
    return this.call(async () => {
      const resource = await create();
      if (this.#controller.signal.aborted) {
        await this.cleanup(() => dispose(resource)).catch(() => {});
        this.#controller.signal.throwIfAborted();
      }
      return resource;
    });
  }
  // Cleanup uses a separate deadline: it may restore controls after cancellation, but must
  // settle before the next execution starts even when the renderer no longer responds.
  cleanup(work) {
    return this.call(work, AbortSignal.timeout(1000));
  }
}
