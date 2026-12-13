import { getStore } from '@edgeone/pages-blob';
import { handleArtifactsRequest } from '../lib/artifacts-handler.js';

export async function onRequest(context) {
  return handleArtifactsRequest(context, () => getStore({ name: 'dsh-storage', consistency: 'strong' }));
}
