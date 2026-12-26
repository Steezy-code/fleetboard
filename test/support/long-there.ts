// For tests that are about something else than when an answer counts (on-screen.test.ts): what comes on screen has
// been there for a while at once, and what is said was begun after it.
import { useOnScreen } from '@/lib/onScreen'
import { useVoice } from '@/voice/thread'

const long = useOnScreen.getInitialState()
useOnScreen.subscribe((s) => void (Object.values(s).some((at) => at > 0) && useOnScreen.setState(long)))
useVoice.setState({ heardAt: Infinity })
