// 外观：localStorage["awb-admin-theme"] = "light" | "dark"；没有时跟随系统。生效方式为 <html data-theme>。
export type Theme = "light" | "dark";
const KEY = "awb-admin-theme";

export function storedTheme(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

export function effectiveTheme(): Theme {
  const s = storedTheme();
  if (s) return s;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function apply(t: Theme | null) {
  if (t) document.documentElement.setAttribute("data-theme", t);
  else document.documentElement.removeAttribute("data-theme");
}

/** 启动时调用，避免刷新后闪一下错误的外观。 */
export function applyStoredTheme() {
  apply(storedTheme());
}

/** 切到另一种外观并记住；返回新外观。 */
export function toggleTheme(): Theme {
  const next: Theme = effectiveTheme() === "dark" ? "light" : "dark";
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* 存不进去只在本次会话内生效 */
  }
  apply(next);
  return next;
}
