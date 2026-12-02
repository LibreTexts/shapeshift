import 'dotenv/config';
import { createServer } from 'node:http';
import { getHeapStatistics } from 'node:v8';
import { JobService } from '../services/job';
import { QueueClient } from '../lib/queueClient';
import { connectDatabase } from '../model';
import { Environment } from '../lib/environment';
import { shutdownMathJax } from '../util/mathjax';
import { log as logService } from '../lib/log';

const logger = logService.child().withContext({ logSource: 'Processor' });

let isActiveWorker = true;

function logMemoryUsage(phase: string, jobId?: string) {
  const usage = process.memoryUsage();
  const metadata = {
    ...(jobId && { jobId }),
    arrayBuffersMB: Math.round(usage.arrayBuffers / 1024 / 1024),
    externalMB: Math.round(usage.external / 1024 / 1024),
    heapTotalMB: Math.round(usage.heapTotal / 1024 / 1024),
    heapUsedMB: Math.round(usage.heapUsed / 1024 / 1024),
    phase,
    rssMB: Math.round(usage.rss / 1024 / 1024),
  };
  logger.withMetadata(metadata).info('Memory usage report');
}

function logHeapLimit() {
  const heapSizeLimit = getHeapStatistics().heap_size_limit;
  logger
    .withMetadata({
      heapSizeLimitMB: Math.round(heapSizeLimit / 1024 / 1024),
      nodeOptions: process.env.NODE_OPTIONS ?? null,
    })
    .info('V8 heap size limit at startup');
}

export async function runProcess() {
  Environment.load();
  await connectDatabase();
  // Answers while the event loop is responsive, so the ECS container health check can see the task.
  const healthPort = Number.parseInt(Environment.getOptional('HEALTH_PORT', '5001'));
  createServer((_req, res) =>
    res.end(JSON.stringify({ healthy: true, msg: 'Processor worker appears healthy.' })),
  ).listen(healthPort);
  logger.info('Shapeshift processor worker started.');
  logHeapLimit();
  const queueClient = new QueueClient();
  const jobModel = new JobService();
  const memoryLogInterval = setInterval(() => logMemoryUsage('periodic'), 60_000);
  while (isActiveWorker) {
    let jobs;
    try {
      jobs = await queueClient.lookForJobs();
    } catch (err) {
      logger.withMetadata({ error: String(err) }).error('Failed to poll SQS, retrying after delay...');
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      continue;
    }
    for (const job of jobs) {
      if (!isActiveWorker) break;
      // Delete the message immediately to prevent multiple workers from processing the same job
      // and/or if the job fails we don't want it to be retried indefinitely.
      await queueClient.deleteJobMessage(job.receiptHandle);
      logMemoryUsage('job-start', job.jobId);
      await jobModel.run(job);
      logMemoryUsage('job-end', job.jobId);
    }
  }
  clearInterval(memoryLogInterval);
  await shutdownMathJax();
  logger.info('Shapeshift processor worker shut down gracefully.');
  process.exit(0);
}

function shutdown() {
  if (!isActiveWorker) return;
  logger.info('Shutdown signal received, finishing current job...');
  isActiveWorker = false;
}

// Register shutdown signal listeners
const signals = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
Object.keys(signals).forEach((signal) => process.on(signal, shutdown));

runProcess();
