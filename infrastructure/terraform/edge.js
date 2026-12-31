import cf from 'cloudfront';
const store = cf.kvs();
async function handler(event) {
    try {
        const region = await store.get('active-region');
        if (region !== 'ap-south-1' && region !== 'ap-southeast-1') throw Error('Invalid origin');
        cf.selectRequestOriginById(region);
        const req = event.request;
        req.headers['x-harbor-active-region'] = {value: region};
        req.headers['x-harbor-viewer'] = {value: event.viewer.ip};
        delete req.headers['x-harbor-origin-token'];
        return req;
    } catch (error) {
        return {statusCode: 503, headers: {'cache-control': {value: 'private, no-store'}}};
    }
}
