package com.skoobi.phone;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

/**
 * A second way back, apart from broadcasts: JobScheduler keeps this periodic
 * job across reboots and runs it about every 15 minutes. The job only starts
 * the service, which checks Skoobi itself.
 */
public final class WatchdogJob extends JobService {
    private static final int JOB_ID = 1;
    private static final long PERIOD_MS = 15 * 60 * 1000L;

    /** Schedules the job unless it is already scheduled. */
    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler.getPendingJob(JOB_ID) != null) {
            return;
        }
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, WatchdogJob.class))
            .setPeriodic(PERIOD_MS)
            .setPersisted(true) // survives a reboot; needs RECEIVE_BOOT_COMPLETED
            .build();
        if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) {
            Log.w(Userland.TAG, "could not schedule the watchdog job");
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        Log.i(Userland.TAG, "trigger: watchdog job");
        if (!new Userland(this).held()) { // the owner stopped Skoobi: leave it off
            SkoobiService.start(this, SkoobiService.ACTION_CHECK);
        }
        return false; // nothing left running in the job
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
