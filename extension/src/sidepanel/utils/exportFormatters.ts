import type {
  AgendaItem,
  FacilitatorPulse,
  FinalMeetingReport,
  TranscriptSegment,
} from '../../shared/messages';

function fmtTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function buildMarkdownExport(params: {
  title: string;
  pulse: FacilitatorPulse | null;
  agendaItems: AgendaItem[];
  segments: TranscriptSegment[];
  finalReport: FinalMeetingReport | null;
}): string {
  if (params.finalReport?.markdown_export) {
    return params.finalReport.markdown_export;
  }

  const lines: string[] = [`# ${params.title || 'Google Meet Session'}`, ''];
  if (params.pulse?.language_mix) {
    lines.push(`**Language Mix:** ${params.pulse.language_mix}`, '');
  }

  lines.push('## Executive Summary');
  if (params.pulse?.executive_summary.length) {
    for (const bullet of params.pulse.executive_summary) {
      lines.push(`- ${bullet}`);
    }
  } else {
    lines.push('- No summary bullets generated yet.');
  }

  const agenda =
    params.pulse?.agenda_updates.length ? params.pulse.agenda_updates : params.agendaItems;
  if (agenda.length) {
    lines.push('', '## Agenda Tracker');
    for (const item of agenda) {
      const box = item.covered ? 'x' : ' ';
      const notes = item.notes ? ` — ${item.notes}` : '';
      lines.push(`- [${box}] **${item.topic}**${notes}`);
    }
  }

  lines.push('', '## Decisions');
  if (params.pulse?.decisions.length) {
    for (const d of params.pulse.decisions) {
      lines.push(`- ${d}`);
    }
  } else {
    lines.push('- None recorded.');
  }

  lines.push('', '## Open Questions');
  if (params.pulse?.open_questions.length) {
    for (const q of params.pulse.open_questions) {
      lines.push(`- ${q}`);
    }
  } else {
    lines.push('- None recorded.');
  }

  lines.push('', '## Action Items');
  if (params.pulse?.action_items.length) {
    lines.push('| Task | Owner | Deadline | Status |', '| --- | --- | --- | --- |');
    for (const a of params.pulse.action_items) {
      lines.push(`| ${a.task} | ${a.owner} | ${a.deadline ?? 'TBD'} | ${a.status} |`);
    }
  } else {
    lines.push('- None captured.');
  }

  lines.push('', '## Transcript');
  if (params.segments.length) {
    for (const seg of params.segments) {
      const overlap = seg.is_overlap
        ? ` *(Overlap${seg.overlap_speakers.length ? `: ${seg.overlap_speakers.join(', ')}` : ''})*`
        : '';
      lines.push(`- **[${fmtTime(seg.timestamp_sec)}] ${seg.speaker}**${overlap}: ${seg.text}`);
    }
  } else {
    lines.push('- No transcript captured.');
  }

  return `${lines.join('\n')}\n`;
}

export function buildFollowUpEmail(params: {
  title: string;
  pulse: FacilitatorPulse | null;
  finalReport: FinalMeetingReport | null;
}): string {
  if (params.finalReport?.follow_up_email) {
    return params.finalReport.follow_up_email;
  }

  const subject = `Subject: Follow-up & Action Items — ${params.title || 'Team Meeting'}`;
  const lines: string[] = [subject, '', 'Hi team,', '', 'Thanks for joining today. Here is a quick recap:'];

  if (params.pulse?.decisions.length) {
    lines.push('', 'Key Decisions:');
    for (const d of params.pulse.decisions) {
      lines.push(`- ${d}`);
    }
  }

  if (params.pulse?.action_items.length) {
    lines.push('', 'Action Items:');
    for (const a of params.pulse.action_items) {
      lines.push(`- ${a.task} — Owner: ${a.owner} (Due: ${a.deadline ?? 'TBD'})`);
    }
  }

  if (params.pulse?.open_questions.length) {
    lines.push('', 'Open Questions to Follow Up:');
    for (const q of params.pulse.open_questions) {
      lines.push(`- ${q}`);
    }
  }

  lines.push('', 'Best regards,');
  return lines.join('\n');
}
