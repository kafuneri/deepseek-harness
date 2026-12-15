import { getStore } from '@edgeone/pages-blob';
import { handleArtifactsRequest, redactErrorDetail } from '../lib/artifacts-handler.js';

export async function onRequest(context) {
  try {
    return await handleArtifactsRequest(context, () => getStore({ name: 'dsh-storage', consistency: 'strong' }));
  } catch (error) {
    const detail = redactErrorDetail(error instanceof Error ? error.message : String(error)) || 'Unknown error';
    return new Response(JSON.stringify({ error: 'artifact_entry_error', detail }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}

export default onRequest;
