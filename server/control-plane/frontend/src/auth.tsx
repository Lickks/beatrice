import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { onAuthExpired, rpc } from "./api";

// 凭证只存在当前标签页（sessionStorage），键名不变。
const KEY = "awb_admin_token";

type AuthValue = {
  token: string | null;
  /** 任一 RPC 返回 401 后为 true：外壳显示「登录已失效」，不自动登出。 */
  expired: boolean;
  login: (token: string) => Promise<void>;
  logout: () => void;
};

const AuthContext = createContext<AuthValue | null>(null);

/** 只有管理员身份才算通过；否则抛出「需要 admin token」。 */
export async function verifyAdminToken(token: string): Promise<void> {
  const who = await rpc<{ kind?: string }>(token, "whoami");
  if (who?.kind !== "admin") throw new Error("需要 admin token");
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem(KEY));
  const [expired, setExpired] = useState(false);

  useEffect(() => onAuthExpired(() => setExpired(true)), []);

  const value = useMemo<AuthValue>(
    () => ({
      token,
      expired,
      async login(t: string) {
        await verifyAdminToken(t);
        sessionStorage.setItem(KEY, t);
        setExpired(false);
        setToken(t);
      },
      logout() {
        sessionStorage.removeItem(KEY);
        setExpired(false);
        setToken(null);
      },
    }),
    [token, expired]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(AuthContext);
  if (!v) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return v;
}
