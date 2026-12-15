export function sameRuntimePath(left: string, right: string, platform?: string): boolean;
export function runtimePathWithin(root: string, candidate: string, platform?: string): boolean;
export function runtimeProcessPath(value: string, platform?: string): string;
export function checkoutLayout(root: string): Readonly<Record<string, string>> | undefined;
export function componentRelative(root: string, relative: string): string;
export function componentPath(root: string, relative: string, ...segments: string[]): string;
