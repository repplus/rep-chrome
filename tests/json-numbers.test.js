import { describe, it, expect, beforeEach } from 'vitest';
import { formatRawResponse } from '../js/network/response-parser.js';
import { generateJsonView } from '../js/ui/json-view.js';

const BODY = '{"id":12345678901234567890,"n":1,"list":[9007199254740993],"s":"\\u10d0"}';

describe('long numbers in responses', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="res-view-json"><div class="json-warning-bar"></div></div>';
    });

    it('stay exact in the raw text', () => {
        const text = formatRawResponse({ status: 200, statusText: 'OK', headers: [], body: BODY });
        expect(text).toContain('"id": 12345678901234567890');
        expect(text).toContain('9007199254740993');
    });

    it('stay exact in the JSON tree', () => {
        const numbers = [...generateJsonView(`HTTP/1.1 200 OK\n\n${BODY}`).querySelectorAll('.json-number')].map(n => n.textContent);
        expect(numbers).toEqual(['12345678901234567890', '1', '9007199254740993']);
    });

    it('other responses still show escaped text readably', () => {
        expect(formatRawResponse({ status: 200, statusText: 'OK', headers: [], body: '{"s":"\\u10d0"}' })).toContain('"s": "ა"');
    });
});
