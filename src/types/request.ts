
import { User } from '../types';
import type { PlanFacts } from '../services/entitlements.service';

// Augment the Express Request type to include the user property
declare global {
  namespace Express {
    export interface Request {
      user?: User;
      tenant?: { storeId: string };
      /** The current shop's plan as `protect` just read it, for isModuleEnabled. */
      planFacts?: PlanFacts;
    }
  }
}

// Keep an empty export to ensure it's treated as a module.
export {};