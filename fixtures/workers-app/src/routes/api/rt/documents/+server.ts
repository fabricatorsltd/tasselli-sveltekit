import { json } from '@sveltejs/kit';
import { downloads } from '../../../../lib/server/realtime';

export const GET = () => json(downloads);
