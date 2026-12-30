// Which task the code running now belongs to.
//
// The engine runs each pipeline inside runInTask(), and whatever the pipeline
// starts (parallel calls, wrapped ones, a call three functions down) can ask
// currentTask(). The model layer uses it to put every call on its task's
// account without each pipeline having to hand the task over.
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage();

export const runInTask = (task, fn) => scope.run(task, fn);
/** The task, or null outside one. */
export const currentTask = () => scope.getStore() || null;
