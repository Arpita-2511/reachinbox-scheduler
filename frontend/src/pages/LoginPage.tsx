import { useState, type FormEvent } from 'react';
import { links } from '../api/client';

const ERRORS: Record<string, string> = {
  access_denied: 'Google sign-in was cancelled.',
  login_failed: 'Google sign-in failed. Please try again.',
};

const FIELD = 'h-10 w-full rounded-lg bg-surface px-3.5 text-[13px] placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-brand-100';

function GoogleLogo() {
  return (
    <svg viewBox="0 0 48 48" className="size-4" aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export function LoginPage({ error }: { error: string | null }) {
  const [notice, setNotice] = useState<string | null>(null);

  // The backend only implements Google OAuth; the email form is shown as designed but says so plainly.
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setNotice('Email and password sign-in is not available. Please use “Login with Google”.');
  }

  return (
    <main className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-[364px] rounded-xl border border-line bg-white px-6 py-10 sm:px-10">
        <h1 className="text-center text-[28px] font-semibold tracking-tight">Login</h1>
        {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-center text-xs text-red-700">{ERRORS[error] ?? ERRORS.login_failed}</p>}

        <a href={links.googleLogin} className="mt-6 flex h-9 w-full items-center justify-center gap-2.5 rounded-lg bg-[#e6f4ea] text-[13px] font-medium text-gray-800 transition hover:bg-[#d8eedf] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600">
          <GoogleLogo /> Login with Google
        </a>

        <div className="my-6 flex items-center gap-3 text-[10px] tracking-wide text-gray-400" role="separator">
          <span className="h-px flex-1 bg-line" />
          or sign up through email
          <span className="h-px flex-1 bg-line" />
        </div>

        <form onSubmit={onSubmit} className="space-y-3" noValidate>
          <label className="block">
            <span className="sr-only">Email ID</span>
            <input type="email" name="email" autoComplete="email" placeholder="Email ID" className={FIELD} />
          </label>
          <label className="block">
            <span className="sr-only">Password</span>
            <input type="password" name="password" autoComplete="current-password" placeholder="Password" className={FIELD} />
          </label>
          {notice && <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">{notice}</p>}
          <button type="submit" className="mt-2 h-10 w-full rounded-lg bg-brand-600 text-[13px] font-medium text-white transition hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600">
            Login
          </button>
        </form>
      </div>
    </main>
  );
}
