import {
  runCoastalSimulation,
  type CoastalPilotDataset,
  type CoastalScenarioParams,
  type CoastalSimulationResult,
} from './coastalFloodEngine';

interface WorkerRequest {
  reqId: number;
  dataset?: CoastalPilotDataset;
  params: CoastalScenarioParams;
}

interface WorkerResponse {
  reqId: number;
  result?: {
    serialized: Omit<CoastalSimulationResult, 'buildings' | 'roads'>;
    buildingsEntries: Array<[string, CoastalSimulationResult['buildings'] extends Map<string, infer V> ? V : never]>;
    roadsEntries: Array<[string, CoastalSimulationResult['roads'] extends Map<string, infer V> ? V : never]>;
  };
  error?: string;
}

let cachedDataset: CoastalPilotDataset | null = null;

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const { reqId, dataset, params } = ev.data;
  try {
    if (dataset) cachedDataset = dataset;
    if (!cachedDataset) throw new Error('Dataset côtier non initialisé dans le worker');
    const res = runCoastalSimulation(cachedDataset, params);
    const { buildings, roads, ...rest } = res;
    const msg: WorkerResponse = {
      reqId,
      result: {
        serialized: rest,
        buildingsEntries: Array.from(buildings.entries()),
        roadsEntries: Array.from(roads.entries()),
      },
    };
    self.postMessage(msg);
  } catch (err) {
    const msg: WorkerResponse = {
      reqId,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(msg);
  }
};
