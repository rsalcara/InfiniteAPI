import { fetchAppIdentity, fetchMapsConfig, probeAuthenticityUpload } from '../src/Utils/meta-graph-probe'

const run = async () => {
	console.log('maps        :', JSON.stringify(await fetchMapsConfig()))
	console.log('authenticity:', JSON.stringify(await probeAuthenticityUpload()))
	console.log('app 1609... :', JSON.stringify(await fetchAppIdentity('1609427805955024')))
	console.log('app 9947... :', JSON.stringify(await fetchAppIdentity('994766073959253')))
}

run()
