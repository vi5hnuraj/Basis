import { downloadJson } from '../api';
import { timestamp } from '../format';
import { human } from '../lib/text';
import type { SimulationEvent } from '../types';
import { Row } from './ui';

/** One decision event with its raw record and a download. No transaction exists to show. */
export function EvidenceView({ event }: { event: SimulationEvent }) {
  return (
    <>
      <h3 style={{ marginTop: 22 }}>{human(event.type)}</h3>
      <Row label="Reason" value={human(event.reason)} />
      <Row label="Observed at" value={timestamp(event.at)} />
      <Row label="Source" value="Synthetic server event" />
      <Row label="Transaction hash" value="None · no broadcast" />
      <Row label="Execution" value="Local simulation only" />
      <pre>{JSON.stringify(event, null, 2)}</pre>
      <button className="primary full" onClick={() => downloadJson(event, `${event.id.replaceAll(':', '-')}-SIMULATION.json`)}>Download this event</button>
      <p className="helper">This record is not a signed commitment, a mainnet receipt, or proof of market performance.</p>
    </>
  );
}
