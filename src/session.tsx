import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import axios from "axios";
import { identifyUser, isEmbedContext, resetUser } from "./posthog";

// Shape returned by GET /api/user/me (200 = logged in, 401 = not).
export interface SessionUser {
  figma_user_id: string;
  handle: string | null;
  img_url: string | null;
  profile_slug: string | null;
  public_enabled: boolean;
}

interface SessionState {
  user: SessionUser | null;
  loggedIn: boolean;
  loading: boolean;
  // Re-fetch /api/user/me. Returns the fresh user (or null if not logged in).
  refresh: () => Promise<SessionUser | null>;
}

const SessionContext = createContext<SessionState>({
  user: null,
  loggedIn: false,
  loading: true,
  refresh: async () => null,
});

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const res = await axios.get("/api/user/me");
      const u = res.data as SessionUser;
      setUser(u);
      // A confirmed session means the last OAuth attempt succeeded — clear the
      // "pending attempt" flag Landing uses to detect a failed/aborted login.
      try {
        localStorage.removeItem("ft_oauth_pending");
      } catch {
        /* ignore storage errors (private mode, etc.) */
      }
      identifyUser(u.figma_user_id, { handle: u.handle });
      return u;
    } catch {
      // 401 (or network) => treat as logged out.
      setUser(null);
      resetUser();
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Embeds are public and never use the session, so skip a request per view.
    if (isEmbedContext()) {
      setLoading(false);
      return;
    }
    refresh();
  }, [refresh]);

  return (
    <SessionContext.Provider
      value={{ user, loggedIn: !!user, loading, refresh }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  return useContext(SessionContext);
}
