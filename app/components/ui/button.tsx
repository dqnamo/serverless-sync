import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../helpers/ui";

export type ButtonVariant = "primary" | "secondary";

export type ButtonProps = {
  variant?: ButtonVariant;
  shadow?: true | false;
} & ComponentPropsWithoutRef<"button">;

export default function Button({
  variant = "primary",
  shadow = true,
  className,
  children,
  ...props
}: ButtonProps) {
  const baseClasses =
    "transition-colors cursor-pointer flex flex-row items-center shrink-0 justify-center w-max px-3 py-2 rounded-radius text-sm leading-none";
  const shadowClasses = shadow ? "mozhi-shadow-sm" : "";

  const variantClasses = {
    primary:
      "border border-grayscale-12 bg-grayscale-12 dark:bg-grayscale-6 dark:border-grayscale-8 dark:text-grayscale-12 text-grayscale-1 hover:border-grayscale-11 hover:bg-grayscale-11 dark:hover:border-grayscale-9 dark:hover:bg-grayscale-7",
    secondary:
      "border border-grayscale-3 bg-grayscale-1 dark:bg-grayscale-3 dark:border-grayscale-5 text-grayscale-11 hover:border-grayscale-4 hover:bg-grayscale-2 hover:text-grayscale-12 dark:hover:border-grayscale-6 dark:hover:bg-grayscale-4",
  };

  return (
    <BaseButton
      className={cn(
        baseClasses,
        variantClasses[variant],
        shadowClasses,
        className,
      )}
      {...props}
    >
      {children}
    </BaseButton>
  );
}
