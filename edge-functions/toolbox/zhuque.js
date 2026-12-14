import { handleZhuqueRequest } from '../lib/zhuque-handler.js';

export async function onRequest(context) {
  try {
    return await handleZhuqueRequest(context);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ ok: false, error: 'zhuque_entry_error', detail: detail.slice(0, 300) }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      },
    );
  }
}

export default onRequest;
