import { redirect } from "next/navigation";

/**
 * /new-tab and /dashboard were two addresses for the same Terminal page. Both
 * now forward to /terminal with their query intact, so bookmarks, restored
 * tabs and links already stored in chats keep landing on the right chat.
 */
export async function redirectToTerminal(
  searchParams: Promise<Record<string, string | string[] | undefined>>,
): Promise<never> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, item);
  }
  const search = query.toString();
  redirect(search ? `/terminal?${search}` : "/terminal");
}
