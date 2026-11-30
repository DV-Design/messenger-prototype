package dev.messenger.prototype.transfer;

import android.app.job.*;

/** Android 14+: the user-initiated data transfer job; it only holds the process while JavaScript moves the bytes. */
public final class LastCallTransferJob extends JobService {
  @Override public boolean onStartJob(JobParameters params) {
    LastCallTransfer.job = params; LastCallTransfer.jobService = this;
    setNotification(params, LastCallTransfer.NOTIFICATION_ID, LastCallTransfer.notification(this), JobService.JOB_END_NOTIFICATION_POLICY_REMOVE);
    return true;
  }
  @Override public boolean onStopJob(JobParameters params) {
    if (LastCallTransfer.job == params) { LastCallTransfer.job = null; LastCallTransfer.jobService = null; }
    // The transfer itself resumes from its saved offset the next time both phones are connected.
    return false;
  }
}
