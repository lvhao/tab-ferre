import { codes, TabError } from './errors.js';

// One execution owns its browser calls until it has unwound, including cleanup. Chrome
// calls cannot be cancelled, so stop awaiting them and reject every subsequent call instead
// of releasing the queue while the old execution can still issue input.
export class Command {
  #controller = new AbortController();
  #timeout;
  #deadline = 0;
  #error;
  #dispatched = false;
  #adapters = new WeakMap();
  chrome;

  constructor(chrome, timeout, action) {
    this.#timeout = timeout;
    this.#deadline = Date.now() + timeout;
    this.#error = new TabError(codes.COMMAND_TIMEOUT,
      `${action} timed out inside the extension; outcome unknown, observe the tab before retrying`);
    this.chrome = this.#adapter(chrome);
  }
  // Milliseconds left before this execution is aborted; callers that add an optional tail
  // (such as settling after an action) must fit inside it instead of tripping the timeout.
  get remaining() { return Math.max(0, this.#deadline - Date.now()); }
  // Set immediately before the action is handed to the page or Chrome. A failure after this
  // point may already have acted, so the host must not retry it automatically.
  get dispatched() { return this.#dispatched; }
  dispatch() { this.#dispatched = true; }
  // Abort signal for waits that do not go through call(), such as settle's timers.
  get signal() { return this.#controller.signal; }
  // Stop a running command from outside its queue: the person asked for control, so the
  // in-flight wait/settle unwinds immediately instead of holding the tab until its timeout.
  interrupt(reason = new TabError(codes.INTERRUPTED, 'Interrupted: the tab was handed to the person')) {
    this.#controller.abort(reason);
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
  async call(work, signal = this.#controller.signal) {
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
