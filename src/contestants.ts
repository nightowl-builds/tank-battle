/** Who sits in each tank slot; on screen they are told apart by tank colour. */
export interface Contestant {
  name: string;
  color: string;
}

export const CONTESTANTS: readonly Contestant[] = [
  { name: '1号', color: '#f2842e' },
  { name: '2号', color: '#ffffff' },
  { name: '3号', color: '#9b59e6' },
  { name: '4号', color: '#2f80ed' },
  { name: '5号', color: '#27ae60' },
  { name: '6号', color: '#e84393' },
];
