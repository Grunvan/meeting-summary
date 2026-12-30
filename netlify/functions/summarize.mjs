import { createWebHandler } from '../../lib/handler.js';

const handler = createWebHandler({ getEnv: () => process.env });

export default async (req, context) => handler(req, context);
