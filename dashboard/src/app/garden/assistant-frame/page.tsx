import { getServerSession } from 'next-auth/next';
import { headers } from 'next/headers';
import { authOptions } from '@/lib/auth-options';
import { quartzUrl } from '@/lib/quartz-url';
import PublishedAssistant from './published-assistant';

export default async function AssistantFrame() {
  const [session, requestHeaders] = await Promise.all([getServerSession(authOptions), headers()]);
  const userId = Number((session?.user as { id?: string } | undefined)?.id);
  const configured = new URL(quartzUrl());
  let origin = configured.origin;
  const referrer = requestHeaders.get('referer');
  if (referrer && URL.canParse(referrer)) {
    const parent = new URL(referrer);
    const loopback = (hostname: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    if (parent.protocol === configured.protocol && parent.port === configured.port &&
        loopback(parent.hostname) && loopback(configured.hostname)) origin = parent.origin;
  }
  return <PublishedAssistant userId={Number.isSafeInteger(userId) && userId > 0 ? userId : null}
    quartzOrigin={origin} />;
}
