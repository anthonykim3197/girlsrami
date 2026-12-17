import { handle } from '../../orders/server.mjs';
export const onRequest = ({ request, env }) => handle('cancel', request, env);
