import type { CSSProperties, ReactNode } from "react";
export function useBuses() { return { buses: [] }; }
export function useDrivers() { return { drivers: [] }; }
// Live Ops' Chat badge; the synthetic Firestore here carries no snapshot metadata.
export function useRideChatUnread() { return 0; }
export function Map({ children, style }: { children: ReactNode; style?: CSSProperties }) { return <div aria-label="Synthetic map" style={style}>{children}</div>; }
export function AdvancedMarker() { return null; }
export function useMap() { return null; }
export function clearCollectionCache() {}
export function clearSettingsCache() {}
export function invalidateLiveBusCache() {}
export function usePathname() { return "/admin"; }
// One stable router like Next's; navigations are recorded, not performed.
const routerReplacements: string[] = [];
Object.assign(window, { qaRouterReplacements: routerReplacements });
const router = { replace: (href: string) => { routerReplacements.push(href); } };
export function useRouter() { return router; }
export function useLinkStatus() { return { pending: false }; }
// A plain anchor that keeps the styling, so link targets are measured as they render (install page, #516).
export default function Link({ children, href, className }: { children: ReactNode; href: string; className?: string }) { return <a href={href} className={className}>{children}</a>; }
