import { useCallback } from 'react';
import type {
  AgendaItem,
  FacilitatorPulse,
  FinalMeetingReport,
  TranscriptSegment,
} from '../../shared/messages';
import { buildFollowUpEmail, buildMarkdownExport } from '../utils/exportFormatters';
import type { ShowSnackbarFn } from './useSnackbar';

interface UseReportExportsParams {
  meetingTitle: string;
  pulse: FacilitatorPulse | null;
  agendaItems: AgendaItem[];
  segments: TranscriptSegment[];
  finalReport: FinalMeetingReport | null;
  showSnackbar: ShowSnackbarFn;
}

export function useReportExports({
  meetingTitle,
  pulse,
  agendaItems,
  segments,
  finalReport,
  showSnackbar,
}: UseReportExportsParams) {
  const copyMarkdown = useCallback(async () => {
    const md = buildMarkdownExport({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      agendaItems,
      segments,
      finalReport,
    });
    try {
      await navigator.clipboard.writeText(md);
      showSnackbar('Markdown report copied to clipboard.');
    } catch {
      showSnackbar('Clipboard write blocked by browser permissions.', 'error');
    }
  }, [agendaItems, finalReport, meetingTitle, pulse, segments, showSnackbar]);

  const copyFollowUpEmail = useCallback(async () => {
    const email = buildFollowUpEmail({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      finalReport,
    });
    try {
      await navigator.clipboard.writeText(email);
      showSnackbar('Follow-up email copied to clipboard.');
    } catch {
      showSnackbar('Clipboard write blocked by browser permissions.', 'error');
    }
  }, [finalReport, meetingTitle, pulse, showSnackbar]);

  const downloadMarkdown = useCallback(() => {
    const md = buildMarkdownExport({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      agendaItems,
      segments,
      finalReport,
    });
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeSlug = (finalReport?.title ?? meetingTitle)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    link.href = url;
    link.download = `${safeSlug || 'meeting-report'}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showSnackbar('Downloaded Markdown report (.md).');
  }, [agendaItems, finalReport, meetingTitle, pulse, segments, showSnackbar]);

  return { copyMarkdown, copyFollowUpEmail, downloadMarkdown };
}
