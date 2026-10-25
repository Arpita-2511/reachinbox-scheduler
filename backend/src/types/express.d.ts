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
    // Same shape as @types/passport's declaration, so Passport's `req.user` and ours merge.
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
