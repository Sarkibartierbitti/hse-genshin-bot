import worker from './index.js';
import { setMarkovModel } from './markov.js';
import model from './private/markov.bin';

setMarkovModel(model);
export default worker;
