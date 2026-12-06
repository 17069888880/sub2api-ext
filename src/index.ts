// Worker entry. The app is created once per isolate; the account snapshot itself lives in D1.
import { createApp, type Env } from './app.ts';

const handle = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // ctx lets a snapshot refresh keep running after the response has been sent.
    return handle(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
