import { Link as RouterLink } from "react-router";

type LinkProps = {
  to: string;
  children: React.ReactNode;
  className?: string;
} & Omit<
  React.AnchorHTMLAttributes<HTMLAnchorElement>,
  "children" | "className" | "href"
>;

export function Link({ to, children, ...props }: LinkProps) {
  const isExternal = to.startsWith("http://") || to.startsWith("https://");

  if (isExternal) {
    return (
      <a href={to} rel="noreferrer noopener" target="_blank" {...props}>
        {children}
      </a>
    );
  }

  return (
    <RouterLink to={to} {...props}>
      {children}
    </RouterLink>
  );
}
