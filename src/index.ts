// Worker entry. The app (and its 30 s account cache) is created once per isolate.
import { createApp, type Env } from './app.ts';

const handle = createApp();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },
} satisfies ExportedHandler<Env>;
