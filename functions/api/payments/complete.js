import { handle } from '../../../orders/server.mjs';
export const onRequest = ({ request, env }) => handle('complete', request, env);
