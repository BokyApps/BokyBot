export interface DesktopUiEnv {
  window?: Window & typeof globalThis;
  document?: Document;
  navigator?: Navigator;
  URLSearchParams?: typeof URLSearchParams;
}

export function mountDesktopUi(env?: DesktopUiEnv): void;
