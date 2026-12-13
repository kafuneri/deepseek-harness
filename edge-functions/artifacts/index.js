import { getStore } from '@edgeone/pages-blob';
import { handleArtifactsRequest } from '../lib/artifacts-handler.js';

export async function onRequest(context) {
  try {
    return await handleArtifactsRequest(context, () => getStore({ name: 'dsh-storage', consistency: 'strong' }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: 'artifact_entry_error', detail: detail.slice(0, 300) }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}

export default onRequest;
