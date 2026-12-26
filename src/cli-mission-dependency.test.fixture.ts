import { job } from './cli-mission-schedule.test.fixture.js';

export const parentAndChild = [
  job('parent', 'write=parent.txt'),
  { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
];
