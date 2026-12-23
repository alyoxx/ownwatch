import { useState } from 'react';
import type { AuthUser } from '../types';
import { apiFetch, setAuthToken } from '../lib/api';

interface SetupAuthViewProps {
  mode: 'setup' | 'login';
  serverName: string;
  onAuthenticated: (user: AuthUser) => void;
}

export function SetupAuthView({ mode, serverName, onAuthenticated }: SetupAuthViewProps) {
  const [name, setName] = useState(serverName || 'OwnWatch');
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      if (mode === 'setup') {
        const res = await apiFetch<{ token: string; user: AuthUser }>('/api/setup', {
          method: 'POST',
          body: JSON.stringify({
            serverName: name.trim() || 'OwnWatch',
            displayName: displayName.trim() || username.trim(),
            username: username.trim(),
            password,
          }),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      } else {
        const res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username: username.trim(), password }),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to continue');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative min-h-screen w-full flex items-center justify-center px-4 py-12 overflow-hidden bg-[#08090c]">
      <img
        src="/src/assets/images/hero_meridian_1798068748185.jpg"
        alt=""
        aria-hidden="true"
        className="absolute inset-0 h-full w-full object-cover opacity-35 scale-105"
      />
      <div className="absolute inset-0 bg-gradient-to-t from-[#08090c] via-[#08090c]/75 to-[#08090c]/60" />

      <div className="relative z-10 w-full max-w-[420px] glass-surface squircle-lg border border-white/12 p-8 shadow-2xl">
        <div className="mb-8">
          <div className="font-display text-lg font-semibold tracking-tight text-[#f5f6f8]">
            OwnWatch
          </div>
          <h1 className="mt-3 font-display text-2xl font-semibold text-[#f5f6f8] tracking-[-0.02em]">
            {mode === 'setup' ? 'Set up your media server' : `Sign in to ${serverName}`}
          </h1>
          <p className="mt-2 text-[13px] leading-relaxed text-[#98a0ae]">
            {mode === 'setup'
              ? 'Create the initial administrator account. Your Movies, Series, and Anime folders are indexed locally in SQLite.'
              : 'Enter your account credentials to browse and stream your local library.'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'setup' ? (
            <>
              <div>
                <label htmlFor="ow-server-name" className="block text-[12px] font-medium text-[#c7cdd8] mb-1.5">
                  Server Name
                </label>
                <input
                  id="ow-server-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full squircle-sm border border-white/12 bg-black/35 px-3.5 py-2.5 text-[14px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  placeholder="Living Room Cinema"
                />
              </div>
              <div>
                <label htmlFor="ow-display-name" className="block text-[12px] font-medium text-[#c7cdd8] mb-1.5">
                  Display Name
                </label>
                <input
                  id="ow-display-name"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full squircle-sm border border-white/12 bg-black/35 px-3.5 py-2.5 text-[14px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  placeholder="Alex"
                />
              </div>
            </>
          ) : null}

          <div>
            <label htmlFor="ow-username" className="block text-[12px] font-medium text-[#c7cdd8] mb-1.5">
              Username
            </label>
            <input
              id="ow-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full squircle-sm border border-white/12 bg-black/35 px-3.5 py-2.5 text-[14px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
              placeholder="admin"
            />
          </div>

          <div>
            <label htmlFor="ow-password" className="block text-[12px] font-medium text-[#c7cdd8] mb-1.5">
              Password
            </label>
            <input
              id="ow-password"
              type="password"
              required
              minLength={mode === 'setup' ? 8 : 1}
              autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full squircle-sm border border-white/12 bg-black/35 px-3.5 py-2.5 text-[14px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
              placeholder={mode === 'setup' ? 'Minimum 8 characters' : '••••••••'}
            />
          </div>

          {error ? (
            <p className="text-[13px] text-rose-400" role="alert">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className="mt-2 w-full squircle-sm bg-[#f5f6f8] py-2.5 text-[14px] font-semibold text-[#08090c] hover:bg-white transition-colors disabled:opacity-60"
          >
            {submitting
              ? mode === 'setup'
                ? 'Creating server…'
                : 'Signing in…'
              : mode === 'setup'
                ? 'Initialize OwnWatch'
                : 'Sign In'}
          </button>
        </form>

        {mode === 'setup' ? (
          <div className="mt-6 border-t border-white/10 pt-4 text-[12px] text-[#697282] space-y-1">
            <div>Folder layout configured automatically:</div>
            <div className="font-mono text-[#98a0ae]">
              Movies/ · Series/ · Anime/
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
