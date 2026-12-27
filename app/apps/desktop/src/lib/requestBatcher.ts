// Many small requests travelling as one, without waiting for company.
//
// Uploading a folder of small files is a long run of tiny JSON questions, each
// of which used to cost a whole round trip. Callers keep asking one question at
// a time; what is asked while an earlier batch is still on its way leaves
// together in the next one. There is no timer: with nothing on its way the
// first question goes at once, so a single file is never slower than before.
//
// Pure (no I/O): the sender is injected.

export interface BatchAnswer {
  status: number;
  body: unknown;
}

export interface BatcherOptions<Q> {
  /** Sends the questions and answers each, in order. Null = it can't: every
   *  caller is told so and asks on its own. */
  send: (questions: Q[]) => Promise<BatchAnswer[] | null>;
  /** Questions in one request. */
  max: number;
  /** Requests on their way at once. */
  inFlight: number;
}

interface Waiting<Q> {
  question: Q;
  resolve: (answer: BatchAnswer | null) => void;
  reject: (error: unknown) => void;
}

export class RequestBatcher<Q> {
  private queue: Waiting<Q>[] = [];
  private flying = 0;
  private scheduled = false;

  constructor(private readonly opts: BatcherOptions<Q>) {}

  ask(question: Q): Promise<BatchAnswer | null> {
    return new Promise((resolve, reject) => {
      this.queue.push({ question, resolve, reject });
      this.schedule();
    });
  }

  /** Everything asked in the same turn of the event loop leaves together. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    while (this.queue.length > 0 && this.flying < this.opts.inFlight) {
      const batch = this.queue.splice(0, this.opts.max);
      this.flying++;
      void this.run(batch);
    }
  }

  private async run(batch: Waiting<Q>[]): Promise<void> {
    try {
      const answers = await this.opts.send(batch.map((w) => w.question));
      batch.forEach((w, i) => {
        const answer = answers?.[i];
        if (answers && !answer) w.reject(new Error("the server left a question unanswered"));
        else w.resolve(answer ?? null);
      });
    } catch (e) {
      for (const w of batch) w.reject(e);
    } finally {
      this.flying--;
      this.schedule();
    }
  }
}
