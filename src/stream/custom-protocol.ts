// What the page and an uploaded program's worker (custom-bot.worker.ts) say to each other: the program's
// text, a check of a program just chosen, then the protocol every program's worker speaks.
import type { WorkerReply, WorkerRequest } from '../players/connection.ts';

export type CustomRequest =
  { type: 'code'; source: string } | { type: 'check'; source: string } | WorkerRequest;

export type CustomReply = { type: 'checked'; name: string | null } | WorkerReply;
