import 'express-session';

/** The signed-in user as exposed to route handlers and the API. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  isAdmin: boolean;
}

declare global {
  namespace Express {
    // Declared the same way as @types/passport so the two stay compatible in Phase 6.
    interface User extends AuthUser {}
    interface Request {
      user?: User;
    }
  }
}

declare module 'express-session' {
  interface SessionData {
    userId?: string;
  }
}
