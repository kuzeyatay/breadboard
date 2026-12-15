// Match the exact label on the disclosure button independently of the
// optional avatar, the elapsed time and the token count in its accessible name.
export function responseDisclosure(page, label) {
  return page.getByRole("button").filter({
    has: page.getByText(label, { exact: true }).and(page.locator(".assistant-response-label")),
  });
}
