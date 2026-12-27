import express from 'express';

/** Refusals raised before a route is reached. Anything else is our fault, and a 500. */
const REFUSED: Record<string, [number, string]> = {
  'entity.parse.failed': [400, 'That request could not be read.'],
  'entity.too.large': [413, 'That is too large to send.'],
  'cors.refused': [403, 'This site may not use the SalePilot API.'],
};

export const errorMiddleware: express.ErrorRequestHandler = (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const refused = REFUSED[err?.type];
  if (refused) return res.status(refused[0]).json({ message: refused[1] });

  console.error(err?.stack || err);
  return res.status(500).json({ message: 'An unexpected server error occurred.' });
};
