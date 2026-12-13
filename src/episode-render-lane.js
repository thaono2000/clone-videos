// One bounded CPU-render handoff. GPU/ASR remain owned by the active job.
export class EpisodeRenderLane {
  #jobs = new Map();
  get size() { return this.#jobs.size; }
  get(id) { return this.#jobs.get(id); }
  values() { return this.#jobs.values(); }
  tryHandoff(job) {
    if (this.#jobs.size || job.controller.signal.aborted) return false;
    this.#jobs.set(job.id, job);
    return true;
  }
  finish(job) {
    if (this.#jobs.get(job.id) === job) this.#jobs.delete(job.id);
  }
}
