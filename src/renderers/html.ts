import { defineRenderer } from './contract.js'
import { domRenderer } from './wc.js'

export default defineRenderer({ id: 'html', extensions: ['.html', '.htm'], ...domRenderer })
