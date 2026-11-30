import type { SimulationSession, SimulationEvent } from '../../worker/src/simulation';
import type { PolicyProposal } from '../../../packages/shared/src/index';

export type { SimulationEvent };
export type State = ReturnType<SimulationSession['getState']> & { running?: boolean; buildSha?: string | null };
export type Draft = PolicyProposal & { id: string };
export type Auth = { id: string; token: string };
