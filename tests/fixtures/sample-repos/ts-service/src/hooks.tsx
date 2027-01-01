import { useFlag } from "@unleash/proxy-client-react";

export function Header() {
  const dark = useFlag("dark-mode");
  return dark ? <DarkHeader /> : <LightHeader />;
}
