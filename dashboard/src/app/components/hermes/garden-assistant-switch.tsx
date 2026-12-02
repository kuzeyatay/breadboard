'use client';

// One garden owns one assistant surface. Keeping this wrapper preserves the
// existing garden routes while ensuring runtime health cannot swap in a second
// launcher with a different identity.

import type { RefObject } from 'react';
import GardenAssistant, { type KnowledgeAssistantScope } from '@/app/garden/garden-assistant';
import type {
  QuartzAssistantSelectionRequest,
  QuartzInlineAnswerStopRequest,
  QuartzInlineAnswerUpdate,
} from '@/lib/quartz-assistant-selection';
import type { QuartzTopologyInvestigationRequest } from '@/lib/quartz-topology-investigation';

interface ActiveMarkdown {
  cluster: string;
  slug: string;
  title?: string;
  content?: string;
  loading?: boolean;
}

interface Props {
  knowledge?: KnowledgeAssistantScope;
  activeClusterSlug: string | null;
  activeClusterName?: string;
  activeMarkdown?: ActiveMarkdown | null;
  selectedTextRequest?: QuartzAssistantSelectionRequest | null;
  topologyInvestigationRequest?: QuartzTopologyInvestigationRequest | null;
  inlineAnswerStopRequest?: QuartzInlineAnswerStopRequest | null;
  onInlineAnswerUpdate?: (update: QuartzInlineAnswerUpdate) => void;
  initialOpen?: boolean;
  launcherHidden?: boolean;
  onPanelWidthChange?: (width: number) => void;
  quartzIframeRef?: RefObject<HTMLIFrameElement | null>;
  quartzOrigin?: string;
  /** The page or file on screen: each has its own chats. */
  pageKey?: string;
}

export default function GardenAssistantSwitch(props: Props) {
  // Keep one stable Assistant entry point regardless of runtime-health changes.
  return <GardenAssistant {...props} />;
}
