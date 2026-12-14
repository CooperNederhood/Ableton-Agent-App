import {
  deriveMetricAttackEvents,
  type MetricAudioObservation,
} from "@ableton-agent/protocol";

export function addStereoMeasurements({ metrics }: MetricAudioObservation) {
  for (const record of metrics.level.records)
    record.crossMean = record.rms[0] * record.rms[1];
  const { records, algorithm } = metrics.attacks;
  const events = ([0, 1] as const).map((channel) =>
    deriveMetricAttackEvents(records, algorithm!, channel),
  );
  for (const record of records) {
    const channel = (index: number) => ({
      events: events[index]!.filter(
        (event) => event.sample === record.support.endSample,
      ),
    });
    record.channels = [channel(0), channel(1)];
  }
  for (const record of metrics["spectral-centroid"].records)
    record.stereoBands = [1, 2, 3].map((leftEnergy) => ({
      leftEnergy,
      rightEnergy: 1,
      crossEnergy: 0,
    }));
}
