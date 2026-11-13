// Sandbox-only typings used when @types/react is not installed (tsconfig.client.sandbox.json).
// A normal `npm install` uses the real @types/react / @types/react-dom instead.
declare module 'react' {
  export type ReactNode = any;
  export type Dispatch<T> = (v: T | ((prev: T) => T)) => void;
  export function useState<T>(init: T | (() => T)): [T, Dispatch<T>];
  export function useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useLayoutEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useRef<T>(init: T): { current: T };
  export function useRef<T>(init: T | null): { current: T | null };
  export function useMemo<T>(fn: () => T, deps: readonly unknown[]): T;
  export function useCallback<T extends (...a: any[]) => any>(fn: T, deps: readonly unknown[]): T;
  export function useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, get: () => T): T;
  export function useId(): string;
  export function createContext<T>(v: T): { Provider: any; _v?: T };
  export function useContext<T>(c: { _v?: T }): T;
  export type CSSProperties = Record<string, string | number | undefined>;
  export type ChangeEvent<T = any> = { target: T; currentTarget: T };
  export type FormEvent<T = any> = { preventDefault(): void; currentTarget: T };
  export type PointerEvent<T = any> = { preventDefault(): void; currentTarget: T; pointerId: number };
  export type KeyboardEvent<T = any> = { key: string; preventDefault(): void; currentTarget: T };
  export type MouseEvent<T = any> = { preventDefault(): void; stopPropagation(): void; currentTarget: T; target: any };
  export const StrictMode: any;
  export const Fragment: any;
}
declare module 'react/jsx-runtime' {
  export const jsx: any;
  export const jsxs: any;
  export const Fragment: any;
  export namespace JSX {
    interface Element {}
    interface IntrinsicAttributes { key?: string | number | null }
    interface IntrinsicElements { [name: string]: any }
  }
}
declare module 'react-dom/client' {
  export function createRoot(el: Element): { render(node: any): void; unmount(): void };
}
