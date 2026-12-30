import { readJsonIfExists } from './config.js'
import { compilePrivacyPolicy, PrivacyError } from './privacy-policy.js'

try {
  const files = process.argv.slice(2)
  if (!files.length || files.length > 2) {
    throw new PrivacyError('Usage: node dist/check-privacy.js USER_FILE [PROJECT_FILE]')
  }
  const sections = files.map((file, index) => {
    const { loaded, warning, values } = readJsonIfExists(file)
    if (!loaded || warning) throw new PrivacyError(`config[${index}]: ${warning ?? 'file missing'}`)
    return values.privacy
  })
  if (sections.every(value => value === undefined)) throw new PrivacyError('Missing top-level privacy section')
  compilePrivacyPolicy(sections, 'dsh')
  console.log('Valid privacy policy.')
} catch (error) {
  console.error(error instanceof PrivacyError ? error.message : 'Privacy check failed.')
  process.exitCode = 1
}
