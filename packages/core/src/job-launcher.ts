import { helperProgram } from './helper-programs'

/**
 * `wlink-job.exe`: a tiny launcher that puts itself into a Windows Job Object with KILL_ON_JOB_CLOSE, then runs
 * the job's command line through cmd.exe. Every process the command starts joins the same job. When the launcher
 * ends for any reason (the job finished, W-Link killed it, or the W-Link app itself died), Windows closes the job
 * and kills every process in it, so nothing is left behind.
 *
 * Its source is native/helpers/wlink-job.cs. The command comes in an environment variable, so no quoting can break it.
 */
/**
 * The launcher's path in `binDir`, or undefined where it is missing (not Windows); the runner then falls back to killing
 * the process tree.
 */
/** The name of a job's Job Object, as the launcher makes it. */
export function jobObjectName(jobId: string): string {
  return `Local\\wlink-job-${jobId}`
}

export function jobLauncher(binDir: string): string | undefined {
  return helperProgram(binDir, 'wlink-job')
}
