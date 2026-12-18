'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getAdminUser } from '@/lib/admin/auth';
import { ADMIN_JOBS, probeCensus, recordAdminAction } from '@/lib/admin/data';
import { dispatchWorkflow } from '@/lib/admin/github';

function done(result: 'ok' | 'error', message: string): never {
  revalidatePath('/admin');
  redirect(`/admin?result=${result}&message=${encodeURIComponent(message)}`);
}

/**
 * Queue one of the scheduled workflows on GitHub Actions. The heavy lifting must
 * not happen inside this request: a full refresh runs for hours.
 */
export async function triggerSync(formData: FormData): Promise<void> {
  const admin = await getAdminUser();
  if (!admin) throw new Error('Not authorised');

  const jobId = String(formData.get('job') || '');
  const job = ADMIN_JOBS.find((candidate) => candidate.id === jobId);
  if (!job) done('error', 'Unknown job.');

  let result: 'ok' | 'error' = 'error';
  let message = '';
  try {
    await dispatchWorkflow(job.workflow);
    result = 'ok';
    message = `${job.label} queued on GitHub Actions.`;
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }

  await recordAdminAction({
    email: admin.email,
    action: `trigger:${job.id}`,
    target: job.workflow,
    status: result,
    detail: message,
  });
  done(result, message);
}

/** One live census request, recorded so the page can show the last result. */
export async function probeCensusAction(): Promise<void> {
  const admin = await getAdminUser();
  if (!admin) throw new Error('Not authorised');

  const check = await probeCensus();
  await recordAdminAction({
    email: admin.email,
    action: 'probe:census',
    target: 'az4n-8mr2',
    status: check.ok ? 'ok' : 'error',
    detail: `${check.latencyMs}ms · HTTP ${check.status ?? 'n/a'} · ${check.message}`,
  });
  done(
    check.ok ? 'ok' : 'error',
    check.ok
      ? `Census responded in ${check.latencyMs} ms.`
      : `Census unavailable (HTTP ${check.status ?? 'n/a'}) in ${check.latencyMs} ms.`
  );
}
